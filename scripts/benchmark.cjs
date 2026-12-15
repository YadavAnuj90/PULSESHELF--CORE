// No target URL accepted. Tests only an ephemeral loopback server and synthetic data.
const {mkdtempSync,rmSync}=require("node:fs"),{tmpdir}=require("node:os"),{join}=require("node:path")
const root=mkdtempSync(join(tmpdir(),"ps-perf-"))
Object.assign(process.env,{DB_DRIVER:"json",MONGODB_URI:"",NODE_ENV:"test",DATA_FILE:join(root,"bench.json"),QUEUE_DRIVER:"memory",REDIS_URL:"",LOCAL_STORAGE_DIR:join(root,"files"),CONNECTOR_SCHEDULER:"off",ACTION_SCHEDULER:"off"})
const {NestFactory}=require("@nestjs/core")
const {AppModule}=require("../dist/app.module")
const {configureApp}=require("../dist/app.setup")
const {DatabaseService}=require("../dist/database/database.service")
const {initialized}=require("../dist/common/finance")
async function run(){
 const app=await NestFactory.create(AppModule,{logger:false})
 try{
 configureApp(app,{globalRateLimitMax:500})
 await app.listen(0,"127.0.0.1")
 const url=(await app.getUrl())+"/api/"
 const signup=await fetch(url+"auth/signup",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"benchmark@example.invalid",name:"Performance lab",brandName:"Synthetic",role:"brand",password:"LocalTest123!"})})
 if(!signup.ok)throw Error("Fixture unavailable")
 const {token,activeOrganization}=await signup.json()
 const organizationId=activeOrganization.id,now=new Date().toISOString()
 await app.get(DatabaseService).insertMany("reconciliations",Array.from({length:1000},(_,i)=>initialized({
 id:"b"+i,organizationId,platform:"Minutes",poNumber:"PO"+i,internalSku:"SKU",sku:"Test",batchId:"bench",sourceRowNumber:i+1,issueType:"Short receipt",model:"OUTRIGHT",poQty:2,invoicedQty:2,grnAcceptedQty:1,expectedPayoutInr:200,actualPayoutInr:100,amountInr:100,deadlineHours:72,createdAt:now,parserVersion:"test",status:"OPEN"},"test")))
 const times=[],start=performance.now()
 await Promise.all(Array.from({length:4},async()=>{
 for(let i=0;i<15;i++){
 const t=performance.now()
 const r=await fetch(url+"enterprise?page="+(i+1),{headers:{authorization:"Bearer "+token},signal:AbortSignal.timeout(15000)})
 const v=await r.json()
 if(!r.ok||v.count!==1000||v.rows.length!==25||v.summary.outstanding!==100000)throw Error("Report mismatch")
 times.push(Math.round(performance.now()-t))
 }
 }))
 times.sort((a,b)=>a-b)
 const p95=times[Math.ceil(times.length*.95)-1]
 console.log(JSON.stringify({cases:1000,concurrency:4,requests:times.length,rps:Math.round(times.length*1000/(performance.now()-start)),medianMs:times[29],p95Ms:p95}))
 if(process.env.BENCH_P95_MS&&p95>Number(process.env.BENCH_P95_MS))throw Error("Configured latency target missed")
 }finally{await app.close();rmSync(root,{recursive:true,force:true})}
}
run().catch(e=>{console.error(e.message);process.exitCode=1})
