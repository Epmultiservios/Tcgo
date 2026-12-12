// Tests del motor sin navegador: normalización, claves, facturación, solver y numeración estable
const fs=require('fs'),path=require('path'),vm=require('vm');
const root=require('path').join(__dirname,'..','public','js')+'/';
const store={}; 
global.window=global; global.localStorage={getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=String(v)},removeItem:k=>delete store[k]};
Object.defineProperty(global,'navigator',{value:{onLine:true,userAgent:'node'},configurable:true}); global.document={addEventListener(){},createElement(){return{}},head:{},body:{}};
global.addEventListener=()=>{}; global.dispatchEvent=()=>{}; global.Event=class{}; global.setInterval=()=>0;
global.crypto=require('crypto').webcrypto;
for(const f of ['core.js','supabase-client.js','geo-cache.js','routing-engine.js']) vm.runInThisContext(fs.readFileSync(root+f,'utf8'),{filename:f});
const T=global.TcGo, N=T.norm; let fail=0;
const eq=(a,b,m)=>{const ok=JSON.stringify(a)===JSON.stringify(b); if(!ok){fail++;console.log('FAIL',m,'\n  got',JSON.stringify(a),'\n  exp',JSON.stringify(b));} else console.log('ok  ',m);};

// --- normalización valenciano/castellano
const k=(a,cp)=>N.addrKey(N.parseAddress(a),cp);
eq(k('Carrer de Sant Roc, 40','46410'),k('Calle San Roc 40','46410'),'Carrer Sant Roc == Calle San Roc');
eq(k('Avinguda Espanya 12','46410'),k('Avenida de España, 12, 2º 3ª','46410'),'Avinguda Espanya == Avenida España (piso ignorado)');
eq(k('Plaça Major 3','46410'),k('Plaza Mayor, 3','46410'),'Plaça Major == Plaza Mayor');
eq(k('Camí Vell 5','46410'),k('Camino Viejo 5','46410'),'Camí Vell == Camino Viejo');
eq(k('Carrer Jaume I 7','46410'),k('Calle Jaime I 7','46410'),'Jaume == Jaime');
eq(k('Calle Agent Tomas Catalan Simo, 120, 46410','46410'),k('Calle Tomas Catalan Simo 120','46410'),'título Agent ignorado');
eq(N.parseAddress('Agent Tomas Catalan Simo, 120, 46410'),{street:'Agent Tomas Catalan Simo',number:'120',suffix:'',cp:'46410'},'parse Agent Tomas Catalan Simo, 120, 46410');
eq(N.parseAddress('Avenida 9 d\'Octubre 14 3ºB').number,'14','número tras "9 d\'Octubre"');
eq(N.parseAddress('Calle Mayor nº 12 piso 3').number,'12','nº marcador');
eq(N.cpFromCode('464100000221416669'),'46410','CP desde waybill');
eq(N.cpFromCode('999990000'),null,'CP inválido');
// --- claves de entrega
const j=T.store.newJornada();
let AT=1000;const mk=(c,addr,dest,tel,extra)=>Object.assign({id:T.util.uid(),codigo:c,addr,dest,tel:tel||'',bulto:'normal',peso_kg:null,addedAt:++AT},extra||{});
j.paquetes.push(
 mk('464100000000000001','Carrer de Sant Roc, 40','Laura Gil'),
 mk('464100000000000002','Calle San Roc 40','Carlos Ruiz'),
 mk('464100000000000003','CARRER SANT ROC 40, 2B','carlos  ruiz'),
 mk('464100000000000004','Calle San Roc 40','', '600111222'),
 mk('464100000000000005','Calle San Roc 40','', '600111222'),
 mk('464100000000000006','Calle San Roc 40','', ''),
 mk('464100000000000007','','',''));
T.model.assignKeys(j);
const keys=new Set(j.paquetes.filter(p=>p.stopKey).map(p=>p.stopKey)); eq(keys.size,1,'una sola parada física');
const ek=new Set(j.paquetes.filter(p=>p.entregaKey).map(p=>p.entregaKey)); eq(ek.size,4,'4 entregas: Laura, Carlos(2), tel(2), sin-nombre');
const ds=T.model.deliveries(j,[...keys][0]); eq(ds.map(d=>d.letter+':'+d.pkgs.length),['A:1','B:2','C:2','D:1'],'letras A/B/C/D y nº de paquetes');
eq(T.model.noAddress(j).length,1,'1 paquete sin dirección');
eq(j.paquetes[6].cp,'46410','sin dirección: CP inferido del waybill');
// --- facturación
const tf={tarifa_principal:2,tarifa_adicional:0.5,umbral_kg:5,supl_pesado:1,supl_extra_kg:0.2};
ds.forEach(d=>{T.store.entrega(j,d.key).estado='entregado'});
j.paquetes[1].bulto='pesado'; j.paquetes[3].peso_kg=7;
const b=T.billing.compute(j,tf);
eq(b.totals.entregas,4,'4 entregas facturadas'); eq(b.totals.adicionales,2,'2 adicionales (Carlos 2º y tel 2º)');
eq(+b.totals.principal.toFixed(2),8,'principales 4x2'); eq(+b.totals.adicional.toFixed(2),1,'adicionales 2x0,5');
eq(+b.totals.suplementos.toFixed(2),2.4,'suplementos: pesado 1 + (1 + 2kg*0,2)');
eq(+b.totals.total.toFixed(2),11.4,'total');
T.store.entrega(j,ds[0].key).estado='incidencia';
eq(T.billing.compute(j,tf).totals.entregas,3,'incidencia no se factura');

// --- solver: zig-zag vs alfabético
function rnd(s){return()=>{s=(s*1664525+1013904223)%4294967296;return s/4294967296}}
const r=rnd(7), pts=[]; for(let i=0;i<122;i++) pts.push({lat:39.18+r()*0.05,lng:-0.33+r()*0.06});
const start={lat:39.17,lng:-0.34}, end={lat:39.45,lng:-0.38};
const nodes=[start,...pts,end]; const Tm=T.route.haversineMatrix(nodes);
// asimetría de prueba: sentido único aleatorio
for(let i=0;i<nodes.length;i++)for(let j2=0;j2<nodes.length;j2++) if(i<j2&&r()<0.2) Tm[i][j2]*=2.5;
const t0=Date.now(); const ord=T.route.solve(Tm,nodes,122); const ms=Date.now()-t0;
eq(ord.length,122,'solver devuelve 122 paradas'); eq(new Set(ord).size,122,'sin repetidos');
const cost=o=>T.route.tourCost([0,...o,123],Tm);
const alpha=Array.from({length:122},(_,i)=>i+1); // "orden de lista"
const shuffled=alpha.slice().sort(()=>r()-0.5);
console.log('coste solver',Math.round(cost(ord)),'| lista',Math.round(cost(alpha)),'| aleatorio',Math.round(cost(shuffled)),'| ms',ms);
if(!(cost(ord)<cost(alpha)*0.35)){fail++;console.log('FAIL solver no mejora lo suficiente');} else console.log('ok   solver mejora >65% vs orden arbitrario');
// determinismo
eq(T.route.solve(Tm,nodes,122),ord,'determinista');
// --- repartidores: asignación por saca y pago por entrega con tarifa propia
{
  const M=T.model;
  const j={id:'j',fecha:'2026-12-12',paquetes:[],paradas:[
    {id:'s1',key:'a',num:1,saca:1,order:0,addr:'A'},{id:'s2',key:'b',num:2,saca:2,order:1,addr:'B'}],entregas:{}};
  const mk=(id,stop,ent,kg)=>({id,codigo:'4641000000'+id,addr:stop,dest:ent,stopKey:stop==='A'?'a':'b',entregaKey:ent,peso_kg:kg,bulto:'normal'});
  j.paquetes=[mk('1','A','x',1),mk('2','A','x',1),mk('3','B','y',8)];
  j.entregas.x={id:'e1',estado:'entregado'}; j.entregas.y={id:'e2',estado:'entregado'};
  j.asign={1:'rep1',2:'rep2'};
  eq(j.paquetes.map(p=>M.repOf(j,p)),['rep1','rep1','rep2'],'repOf por saca');
  j.paquetes[2].repartidor='rep1'; eq(M.repOf(j,j.paquetes[2]),'rep1','repOf: la asignación por paquete manda');
  j.paquetes[2].repartidor=null;
  const t={tarifa_principal:2,tarifa_adicional:1,umbral_kg:5,supl_pesado:1.5,supl_extra_kg:0};
  const a=T.billing.compute(j,t,'rep1'), b=T.billing.compute(j,t,'rep2');
  eq([a.totals.entregas,a.totals.paquetes,a.totals.total],[1,2,3],'rep1: 1 entrega, 2 paquetes = 2+1');
  eq([b.totals.entregas,b.totals.total],[1,3.5],'rep2: principal + suplemento pesado');
  j.entregas.y.estado='pendiente'; eq(T.billing.compute(j,t,'rep2').totals.total,0,'sin entregar no se paga');
  eq(M.repCounts(j),{rep1:2,rep2:1},'repCounts');
}
// --- geocodificador: selección de portal en Cartociudad (respuestas reales de Sueca)
{
  const G=T.geo, cand=(addr,pn,lat,lng,ext)=>({type:'portal',address:addr,portalNumber:pn,lat,lng,postalCode:'46410',muni:'Sueca',extension:ext||null});
  const list=[cand('CALLE SEQUIAL DEL 71 A, Sueca',71,39.20606,-0.31065,'A'),cand('CALLE SEQUIAL DEL 11, Sueca',11,39.20340,-0.31063),cand('CALLE SEQUIAL DEL 69, Sueca',69,39.2058,-0.3106),cand('CALLE FORESSOS DELS 71, Sueca',71,39.1,-0.2)];
  const q=(street,number)=>({tokens:N.streetTokens(street),number,cp:'46410'});
  let r=G.cartoPick(list,q('Carrer del Sequial','71'),'Sueca');
  eq([r.conf,+r.lat.toFixed(4)],['exact',39.2061],'cartociudad: portal exacto (no la calle equivocada)');
  r=G.cartoPick(list,q('Carrer del Sequial','73'),'Sueca'); eq([r.conf,+r.lat.toFixed(3)],['calle',39.206],'cartociudad: sin portal exacto -> el más cercano, dudoso');
  eq(G.cartoPick(list,q('Carrer de la Punta','5'),'Sueca'),null,'cartociudad: calle distinta -> descartado');
  eq(G.cartoPick([cand('CALLE SEQUIAL DEL 71, Cullera',71,1,1)].map(x=>Object.assign(x,{postalCode:'46400',muni:'Cullera'})),q('Carrer del Sequial','71'),'Sueca'),null,'cartociudad: otro municipio -> descartado');
}
console.log(fail?('\n'+fail+' FALLOS'):'\nTODO OK'); process.exit(fail?1:0);
