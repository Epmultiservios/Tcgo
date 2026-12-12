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


{ // desplazamiento vertical de la lista: imagen sintética de tarjetas repetidas con texto distinto
  const w=480,h=1040,k=3; let seed=7; const rnd=()=>{seed=(seed*1103515245+12345)&0x7fffffff;return seed/0x7fffffff;};
  const rows=[]; for(let y=0;y<h*3;y++){ const card=Math.floor(y/140), inCard=y%140; rows.push(inCard<8?250:(inCard<110?(rnd()<0.18?30:235):245)); }   // 'tarjetas' iguales con ruido propio
  const img=(off)=>{const g=new Float32Array(w*h);for(let y=0;y<h;y++)for(let x=0;x<w;x++){g[y*w+x]=(x*7+y*13+Math.floor(off+y)*31)%11<3?20:rows[off+y];}return g;};
  const base=img(300); const mk=(off)=>{const g=new Float32Array(w*h);for(let y=0;y<h;y++){const r=rows[off+y];for(let x=0;x<w;x++){g[y*w+x]=((x*5+(off+y)*17)%13<4)?r*0.2:r;}}return g;};
  const A=P.bandOf(mk(300),w,h), B=P.bandOf(mk(390),w,h), C=P.bandOf(mk(300),w,h);
  const v=P.vshift(A,B), v0=P.vshift(A,C);
  eq(v.ok,true,'vshift fiable con desplazamiento de 90 px'); eq(Math.round(v.d*k/10)*10, 90,'vshift ≈ 90 px (est. '+v.d*k+')');
  eq(Math.abs(v0.d),0,'vshift 0 cuando no hay movimiento');
  const Z=P.bandOf(new Float32Array(w*h).fill(255),w,h); eq(P.vshift(A,Z).ok,false,'cambio de pantalla -> no fiable'); }

{ const a=P.scanLotes('Julia Lledo\n620520573\nTotal de paquetes 3\nCARRER CULLERA 17\nMaria Sanfelix\n617 615 131\nTotal de paquetes 2',{});
  P.scanLotes('Julia Lledo\n620520573\nTotal de paquetes 3',a);
  eq(P.lotesTotal(a),{tarjetas:2,paquetes:5},'lotes: 2 tarjetas, 5 paquetes (sin contar dos veces la misma)'); }
console.log(fail?fail+' FALLOS':'TODO OK'); process.exit(fail?1:0);

// ---- lotes ("Entregado en lote", sin códigos) ----
{
  const P = TcGo.ingesta;
  const txt = [
    '46410, SUECA', 'Carrer de Cullera, 17, 46410 Sueca, Valencia, España', 'Entregado en lote 0',
    '8, Julia Lledo', 'DU 620520573', 'S Total de paquetes 3', '9 CARRER CULLERA 17 Med movil',
  ].join('\n');
  const l = P.parseLotes(txt);
  assert.strictEqual(l.length, 1, 'un lote');
  assert.strictEqual(l[0].tel, '620520573'); assert.strictEqual(l[0].n, 3); assert.strictEqual(l[0].cp, '46410');
  assert.strictEqual(l[0].dest, 'Julia Lledo');
  const m = new Map(); P.mergeLotes(l, m); P.mergeLotes(l, m);
  assert.strictEqual(P.lotesList(m).length, 1, 'mismo teléfono = un solo lote');
  console.log('lotes OK');
}
