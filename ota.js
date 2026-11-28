// Altimetre V3 dahili OTA — yalnızca uygulama FLASH. BLEOTA 0x8018/0x8020/0x8022 protokolü.
// Kaynak/protokol referansı: https://github.com/gb88/BLEOTA (AGPL-3.0 projesi)
// Bu kod özgün bir uygulamadır; fiziksel iPhone donanım testi henüz yapılmamıştır.
'use strict';
(function(){
const OTA_FW='00008020-0000-1000-8000-00805f9b34fb';
const OTA_CMD='00008022-0000-1000-8000-00805f9b34fb';
const SIZE=4096;
const get=id=>document.getElementById(id);
let slot=0, ready=false, file=null, firmware=null, uploading=false, abortRequested=false;
let cmdChar=null,fwChar=null,mtuPayload=20,pendingAck=null,stopping=false;
const idle=()=>new Promise(resolve=>setTimeout(resolve,0));
function report(s,error=false){
  const line='['+new Date().toLocaleTimeString('tr-TR')+'] '+s;
  const container=get('otaLog');
  if(!container)return;
  if(container.textContent==='OTA günlüğü burada görünecek.')container.textContent='';
  const el=document.createElement('div');el.textContent=line;el.className=error?'bad':'info';
  container.appendChild(el);container.scrollTop=container.scrollHeight;
}
function setProgress(n,descr){
  const p=Math.min(100,Math.max(0,Math.round(n)));
  get('otaProgressWrap').hidden=false;
  get('otaProgress').value=p;
  get('otaPercent').textContent='%'+p;
  get('otaProgressText').textContent=descr;
}
function setButtons(){
  get('otaFirmwareFile').disabled=uploading;
  get('otaChooseFileBtn').disabled=uploading;
  get('otaPrepareBtn').disabled=uploading||busy||batchBusy||historyBusy||!connected||!ready||!file;
  get('otaStartBtn').disabled=uploading||busy||batchBusy||historyBusy||!connected||!ready||!firmware||firmware.byteLength>slot;
  get('otaCancelBtn').hidden=!uploading;
  get('openOtaBtn').disabled=uploading;
  get('otaStatusBtn').disabled=uploading||busy||batchBusy||historyBusy||!connected;
}
window.altimetreOtaSetSlot=(bytes,isReady)=>{
  slot=Number.isFinite(bytes)?bytes:0;ready=Boolean(isReady&&slot>0);
  firmware=null;
  get('otaFileCheck').textContent=ready?'OTA hazır: '+(slot/1048576).toFixed(2)+' MB. Şimdi dosyayı doğrulayın.':'OTA alanı kullanılamıyor; güncelleme başlatılamaz.';
  setButtons();
};
// CRC-16/CCITT, init=0. BLEOTA firmware sector and command ACK uses this CRC.
function otaCrc16(bytes,seed=0){
  let crc=seed;
  for(const byte of bytes){crc^=byte<<8;for(let k=0;k<8;k++)crc=(crc&0x8000)?((crc<<1)^0x1021)&65535:(crc<<1)&65535;}
  return crc;
}
function buildCommand(id,total=0){
  const b=new Uint8Array(20);const view=new DataView(b.buffer);
  view.setUint16(0,id,true);view.setUint32(2,total,true);
  view.setUint16(18,otaCrc16(b.subarray(0,18)),true);
  return b;
}
function buildPackets(bytes,sector,payloadSize){
  const packets=[];let ofs=0,seq=0,crc=0;
  // Reserve two bytes for CRC on final packet; never exceed probed ATT length.
  while(bytes.length-ofs>payloadSize-2){
    const remaining=bytes.length-ofs;
    const n=Math.min(payloadSize,remaining-(payloadSize-2));
    const chunk=bytes.subarray(ofs,ofs+n);
    const out=new Uint8Array(3+n);out[0]=sector&255;out[1]=(sector>>8)&255;out[2]=seq++;
    out.set(chunk,3);packets.push(out);crc=otaCrc16(chunk,crc);ofs+=n;
    if(seq>=255)throw new Error('Çok küçük BLE paketi; sektör için sıra numarası taştı.');
  }
  const chunk=bytes.subarray(ofs);crc=otaCrc16(chunk,crc);
  const last=new Uint8Array(3+chunk.length+2);
  last[0]=sector&255;last[1]=(sector>>8)&255;last[2]=255;
  last.set(chunk,3);last[last.length-2]=crc&255;last[last.length-1]=crc>>8;
  packets.push(last);return packets;
}
function createWait(type,id,timeout){
  if(pendingAck)throw new Error('Önceki OTA yanıtı bekleniyor.');
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{
      if(pendingAck&&pendingAck.type===type&&pendingAck.id===id){pendingAck=null;reject(new Error(type+' yanıtı zaman aşımına uğradı ('+id+').'));}
    },timeout);
    pendingAck={type,id,resolve,reject,timer};
  });
}
function clearWait(error){
  if(!pendingAck)return;
  const w=pendingAck;pendingAck=null;clearTimeout(w.timer);
  if(error)w.reject(error);else w.resolve(true);
}
function handleAck(evt,type){
  const dv=evt.target.value;if(!dv||dv.byteLength<20)return;
  const b=new Uint8Array(dv.buffer,dv.byteOffset,dv.byteLength);
  if(otaCrc16(b.subarray(0,18))!==dv.getUint16(18,true))return;
  const w=pendingAck;if(!w||w.type!==type)return;
  if(type==='cmd'){
    if(dv.getUint16(0,true)!==3||dv.getUint16(2,true)!==w.id)return;
    const code=dv.getUint16(4,true);
    if(code!==0)clearWait(new Error('OTA komut hatası: '+code+' (imza/alan/firmware kontrolü).'));
    else clearWait();
  }else{
    if(dv.getUint16(0,true)!==w.id)return;
    const code=dv.getUint16(2,true);
    if(code!==0)clearWait(new Error('Sektör '+w.id+' hata: '+code));
    else clearWait();
  }
}
async function command(id,total=0){
  const wait=createWait('cmd',id,15000);
  try{await cmdChar.writeValueWithoutResponse(buildCommand(id,total));await wait;}
  catch(e){if(pendingAck){pendingAck.reject(e);clearTimeout(pendingAck.timer);pendingAck=null;wait.catch(()=>{});}throw e;}
}
async function sectorSend(block,idx){
  const packets=buildPackets(block,idx,mtuPayload);
  for(let attempt=1;attempt<=3;attempt++){
    const wait=createWait('fw',idx,60000);
    try{
      for(let i=0;i<packets.length;i++){
        await fwChar.writeValueWithoutResponse(packets[i]);
        if(i%8===7)await idle();
      }
      await wait;return;
    }catch(e){
      if(pendingAck){pendingAck.reject(e);clearTimeout(pendingAck.timer);pendingAck=null;wait.catch(()=>{});}
      if(attempt===3||abortRequested||!device?.gatt?.connected)throw new Error('Sektör '+idx+' aktarımı başarısız: '+e.message);
      report('Sektör '+idx+' tekrar deneniyor ('+(attempt+1)+'/3).',true);
      await new Promise(resolve=>setTimeout(resolve,300));
    }
  }
}
async function initChars(){
  const service=await device.gatt.getPrimaryService(OTA_SERVICE);
  cmdChar=await service.getCharacteristic(OTA_CMD);
  fwChar=await service.getCharacteristic(OTA_FW);
  await cmdChar.startNotifications();
  await fwChar.startNotifications();
  cmdChar.addEventListener('characteristicvaluechanged',e=>handleAck(e,'cmd'));
  fwChar.addEventListener('characteristicvaluechanged',e=>handleAck(e,'fw'));
  const tests=[510,247,185,122,23];
  let accepted=0;
  for(const n of tests){
    try{await fwChar.writeValueWithoutResponse(new Uint8Array(n));accepted=n;break;}
    catch(e){report(n+' bayt BLE yazımı desteklenmedi.');}
  }
  if(accepted<23)throw new Error('BLE MTU paket boyutu saptanamadı. Harici OTA aracını kullanın.');
  mtuPayload=accepted-3;
  report('OTA servisi bulundu; BLE paket sınırı '+accepted+' bayt.');
}
async function checkFile(){
  if(!connected)throw new Error('Önce cihaza Bluetooth ile bağlanın.');
  if(!ready||slot<=0)throw new Error('Önce OTA alanını kontrol et düğmesine basın.');
  if(!file||!(/\.ino\.bin$/i.test(file.name)))throw new Error('Yalnızca .ino.bin uzantılı uygulama firmware dosyası seçin.');
  if(!/altimetre/i.test(file.name)||!/c3/i.test(file.name))throw new Error('Dosya adında Altimetre ve C3 bulunmalı. Farklı projeye ait firmware yüklemeyin.');
  if(file.size<65536)throw new Error('Firmware beklenenden çok küçük.');
  if(file.size>slot)throw new Error('Firmware OTA alanından büyük: '+file.size+' > '+slot+'.');
  const data=new Uint8Array(await file.arrayBuffer());
  if(data[0]!==0xe9)throw new Error('ESP uygulama firmware başlığı geçersiz (0xE9 yok).');
  const chip=data[12]|(data[13]<<8);
  if(chip!==5)throw new Error('Bu dosya ESP32-C3 için değil (chip ID='+chip+').');
  firmware=data;
  get('otaFileCheck').textContent='Hazır: '+file.name+' · '+(file.size/1048576).toFixed(2)+' MB · ESP32-C3 firmware. OTA alanı '+(slot/1048576).toFixed(2)+' MB.';
  report('Dosya denetimi tamam: '+file.name);
  setButtons();
}
async function update(){
  if(uploading||!connected||!firmware||!ready)return;
  if(!confirm('Bu işlem ESP32-C3 yazılımını Bluetooth ile değiştirecek. Dosya bu Altimetre için hazırlandı mı ve cihazın gücü kesintisiz mi?'))return;
  uploading=true;abortRequested=false;stopping=false;busy=true;stopAuto();stateUi();setButtons();
  let ok=false;
  try{
    if(!device?.gatt?.connected)throw new Error('Bluetooth bağlantısı koptu.');
    setProgress(0,'OTA servisine hazırlanıyor…');
    await initChars();
    report('Firmware FLASH aktarımı başlatılıyor: '+firmware.byteLength+' bayt.');
    await command(1,firmware.byteLength);
    report('Cihaz OTA başlangıcını onayladı.');
    const count=Math.ceil(firmware.length/SIZE);
    for(let sector=0;sector<count;sector++){
      if(abortRequested)throw new Error('Kullanıcı iptal istedi.');
      const block=firmware.subarray(sector*SIZE,Math.min((sector+1)*SIZE,firmware.length));
      await sectorSend(block,sector);
      const done=Math.min((sector+1)*SIZE,firmware.length);
      setProgress(done*100/firmware.length,done+'/'+firmware.length+' bayt · sektör '+(sector+1)+'/'+count);
      if((sector+1)%20===0||sector===count-1)report('Sektör '+(sector+1)+'/'+count+' OK');
    }
    if(abortRequested)throw new Error('Kullanıcı iptal istedi.');
    stopping=true;
    report('STOP ve doğrulama ACK bekleniyor…');
    await command(2);
    ok=true;
    setProgress(100,'Aktarım onaylandı. Cihaz yeniden başlayacak.');
    report('OTA tamamlandı! Yeniden bağlanıp sürümü okuyun.');
    get('otaHelpText').textContent='Güncelleme onaylandı. Cihaz yeniden başladıktan sonra tekrar bağlanıp Sürümü oku ile kontrol edin.';
  }catch(e){
    report('OTA tamamlanamadı: '+e.message,true);
    get('otaHelpText').textContent='Aktarım tamamlanamadı. Gücü kontrol edip yeniden bağlanın; gerekirse çalışan harici OTA aracını kullanın.';
    // Do not send final STOP for an incomplete image. Disconnect below. 
  }finally{
    uploading=false;stopping=false;abortRequested=false;firmware=null;ready=false;slot=0;
    if(pendingAck){clearWait(new Error('OTA oturumu sonlandı.'));}
    if(device?.gatt?.connected){
      try{device.gatt.disconnect();}catch(_){}
    }
    busy=false;stateUi();setButtons();
    if(!ok)report('Eski firmware korunmuş olabilir. Cihazı yeniden başlatıp VER ile doğrulayın.',true);
  }
}
get('otaChooseFileBtn').addEventListener('click',()=>{
  if(uploading)return;
  get('otaFirmwareFile').click();
});
get('otaFirmwareFile').addEventListener('change',e=>{
  file=e.target.files?.[0]||null;firmware=null;
  get('otaFileCheck').textContent=file?'Dosya seçildi: '+file.name+' ('+(file.size/1048576).toFixed(2)+' MB). Doğrula düğmesine basın.':'Dosya seçilmedi.';
  setButtons();
});
get('otaPrepareBtn').addEventListener('click',()=>{checkFile().catch(e=>{firmware=null;get('otaFileCheck').textContent=e.message;report(e.message,true);setButtons();});});
get('otaStartBtn').addEventListener('click',update);
get('otaCancelBtn').addEventListener('click',()=>{abortRequested=true;report('İptal istendi; mevcut BLE sektör işlemi tamamlanınca duracak.');});
// Connection-state callback invoked by existing panel stateUi().
window.altimetreOtaSyncButtons=setButtons;
setButtons();
// Provide pure-function tests without exposing firmware data.
window.__otaUnit={crc16:otaCrc16,buildCommand,buildPackets};
})();
