// Ajustes nos projetos nativos gerados por `npx cap add` (idempotente).
import fs from 'node:fs';
const which = process.argv[2];

if (which === 'ios') {
  const f = 'ios/App/App/Info.plist';
  let s = fs.readFileSync(f, 'utf8');
  const add = (key, xml) => {
    if (s.includes(`<key>${key}</key>`)) return;
    s = s.replace(/<\/dict>\s*<\/plist>\s*$/, `\t<key>${key}</key>\n\t${xml}\n</dict>\n</plist>\n`);
  };
  // iOS 14+: pede permissão de "Rede Local" (obrigatório para falar com a WING).
  add('NSLocalNetworkUsageDescription', '<string>O WING Retorno precisa acessar a rede local para controlar sua mixagem na console Behringer WING.</string>');
  add('UIStatusBarHidden', '<true/>');
  fs.writeFileSync(f, s);
  console.log('Info.plist ajustado');
}

if (which === 'android') {
  const f = 'android/app/src/main/AndroidManifest.xml';
  let s = fs.readFileSync(f, 'utf8');
  // tela cheia sem barra de título; permissões vêm do plugin wing-udp (merge automático)
  if (!s.includes('android:screenOrientation')) {
    s = s.replace('android:name=".MainActivity"', 'android:name=".MainActivity"\n            android:screenOrientation="fullUser"');
  }
  fs.writeFileSync(f, s);
  console.log('AndroidManifest ajustado');
}
