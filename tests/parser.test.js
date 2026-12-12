const fs=require('fs'),vm=require('vm'),path=require('path');
global.window=global; vm.runInThisContext(fs.readFileSync(path.join(__dirname,'..','public','js','ingesta-parser.js'),'utf8'));
const P=global.TcGo.ingesta; let fail=0; const eq=(a,b,m)=>{const ok=JSON.stringify(a)===JSON.stringify(b);if(!ok){fail++;console.log('FAIL',m,JSON.stringify(a),JSON.stringify(b))}else console.log('ok  ',m)};
// texto + dedupe por waybill uniendo campos (fotogramas parciales)
const t=P.parseText("464100000221416669\nLAURA GIL\n600111222\n\n464100000221416669\nLAURA GIL\nCarrer de Sant Roc, 40, 46410 Sueca\nClaim weight: 6.5kg");
eq(t.length,1,'dedupe por waybill'); eq([t[0].dest,t[0].addr,t[0].tel,t[0].peso_kg,t[0].seen],['LAURA GIL','Carrer de Sant Roc, 40, 46410 Sueca','600111222',6.5,2],'campos unidos entre fotogramas');
// CSV con cabecera española, ; y comillas
const csv='Tracking;Dirección;CP;Municipio;Destinatario;Teléfono;Peso\n464100000221416669;"Carrer Sant Roc, 40";46410;Sueca;Laura Gil;600 111 222;1,2\n464100000221416670;Calle Mayor 3;46400;Cullera;Ana;;\n';
const r=P.fromRows(P.parseCsvText(csv));
eq(r.map(x=>[x.codigo.slice(-2),x.addr,x.dest,x.tel,x.peso_kg]),[['69','Carrer Sant Roc, 40, 46410 Sueca','Laura Gil','600111222',1.2],['70','Calle Mayor 3, 46400 Cullera','Ana','',null]],'CSV: mapeo de columnas CP+Municipio');
// Excel-like rows sin cabecera
const r2=P.fromRows([['464100000221416669','Laura','C/ Mayor 3','600111222'],['464100000221416670','Ana','Avinguda Espanya 2','611222333']]);
eq(r2.length,2,'filas sin cabecera: detecta tracking por contenido'); eq(r2[0].tel,'600111222','tel detectado');
// JSON
eq(P.fromJson({packages:[{waybill:'464100000221416669',address:'C/ X 1',receiver:'Z',phone:'+34 600111222',weight:'2,5'}]})[0].peso_kg,2.5,'JSON claves alternativas');
// nitidez: patrón nítido vs desenfocado
const w=64,h=64,sharp=new Float32Array(w*h),blur=new Float32Array(w*h);
for(let y=0;y<h;y++)for(let x=0;x<w;x++){sharp[y*w+x]=((x>>2)+(y>>2))%2?255:0;}
for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){let s=0;for(let a=-1;a<=1;a++)for(let b=-1;b<=1;b++)s+=sharp[(y+a)*w+x+b];blur[y*w+x]=s/9;}
const vs=P.laplacianVariance(sharp,w,h), vb=P.laplacianVariance(blur,w,h); console.log('lap sharp',vs|0,'blur',vb|0);
eq(vs>vb*3,true,'Laplaciana: nítido ≫ borroso');
// selección de fotogramas
const st={sharps:[],lastSig:null}; const sig=P.signature(sharp,w,h), sig2=P.signature(blur,w,h);
for(let i=0;i<10;i++){st.sharps.push(1000);}
eq(P.shouldProcess(st,5,sig).ok,false,'descarta borroso'); eq(P.shouldProcess(st,1000,sig).ok,true,'acepta nítido'); eq(P.shouldProcess(st,1000,sig).why,'repetido','descarta repetido');

// --- Tarjetas Cainiao (el código va al final de cada tarjeta) ---
(function () {
  const T = global.TcGo.ingesta;
  const r = T.parseText(`Ruta\nPara hacer 147\n46410, Sueca\nCalle Vall De Carrasquer 16 /p\nuerya 4 ©\n1o Intento Entrega a domicilio\n& Marinova Hristina\n0 +34669479707\nEl 464100000119854995 ©\n199] Mark Fail Entrega\n46410, SUECA\nCARRER VICENTA CARRASQUER\n35 optica mila\nEntregado en lote\nMaria Sanfelix Rubio\n617615131\n464190000119985613\nMark Fail Entrega\nHogar Lista Mapa`);
  const ok = r.length === 2 && r[0].dest === 'Marinova Hristina' && r[0].tel === '669479707' && /Carrasquer 16/.test(r[0].addr)
    && r[1].codigo === '464100000119985613' && r[1].cp === '46410' && r[1].dest === 'Maria Sanfelix Rubio';
  console.log(ok ? 'ok   tarjetas Cainiao (código al final, CP corrige dígito)' : 'FAIL tarjetas ' + JSON.stringify(r));
  if (!ok) fail++;
})();

{ const acc={}; ['Asignado 0 Para hacer 0 Completado 0 Fallar 111','Mark Fail 111 Incidencias 0','Fallar 111','Fallar 11','Mark Fail 111'].forEach(t=>P.scanCounts(t,acc));
  eq(P.expectedFrom(acc),111,'contador esperado 111 (voto por mayoría, ignora lecturas sueltas)');
  eq(P.expectedFrom(P.scanCounts('Para hacer 147 Completado 0',P.scanCounts('Para hacer 147',{}))),147,'Para hacer 147');
  eq(P.expectedFrom(P.scanCounts('Fallar 7',{})),null,'una sola lectura no basta'); }

console.log(fail?fail+' FALLOS':'TODO OK'); process.exit(fail?1:0);
