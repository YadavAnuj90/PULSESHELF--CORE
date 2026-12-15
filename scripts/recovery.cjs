// Encrypted logical snapshot. Restores are restricted to new, isolated databases.
const {mongo:{MongoClient,BSON}}=require("mongoose")
const fs=require("node:fs"),path=require("node:path"),crypto=require("node:crypto")
const {pipeline}=require("node:stream/promises"),{createGunzip,createGzip}=require("node:zlib")
const {createInterface}=require("node:readline")
function key(){
 const v=process.env.BACKUP_KEY
 if(!/^[a-f0-9]{64}$/i.test(v||""))throw Error("BACKUP_KEY must contain 32 random bytes in hex")
 return Buffer.from(v,"hex")
}
async function snapshot(uri,dir){
 const client=new MongoClient(uri),db=client.db(),session=client.startSession({snapshot:true})
 if(["test","admin","config","local"].includes(db.databaseName))throw Error("Specify the application database")
 const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv("aes-256-gcm",key(),iv)
 const file=path.join(dir,"ps-"+Date.now()+"-"+iv.toString("hex")+".psb")
 fs.mkdirSync(dir,{recursive:true,mode:0o700})
 let count=0
 async function* rows(){
 const list=await db.listCollections({type:"collection"}).toArray()
 if(!list.length)throw Error("Empty source")
 for(const {name} of list){
 if(name.startsWith("system."))continue
 const source=db.collection(name)
 const indexes=(await source.indexes()).filter(i=>i.name!=="_id_").map(({ns,v,...i})=>i)
 yield JSON.stringify({name,indexes})+"\n"
 for await(const b of source.find({},{raw:true,session,batchSize:250})){
 yield b.toString("base64")+"\n";count++
 }
 }
 yield JSON.stringify({count})+"\n"
 }
 try{
 fs.writeFileSync(file+".pending",iv,{flag:"wx",mode:0o600})
 await pipeline(rows(),createGzip(),cipher,fs.createWriteStream(file+".pending",{flags:"a"}))
 fs.appendFileSync(file+".pending",cipher.getAuthTag())
 fs.renameSync(file+".pending",file)
 return {file,count}
 }finally{await session.endSession();await client.close()}
}
async function restore(uri,file){
 const client=new MongoClient(uri),db=client.db()
 if(!/^ps_restore_[a-zA-Z0-9_]+$/.test(db.databaseName))throw Error("Choose a new ps_restore_ database")
 const k=key(),fd=fs.openSync(file,"r"),size=fs.fstatSync(fd).size
 const iv=Buffer.alloc(12),tag=Buffer.alloc(16)
 fs.readSync(fd,iv,0,12,0);fs.readSync(fd,tag,0,16,size-16);fs.closeSync(fd)
 const decrypt=()=>crypto.createDecipheriv("aes-256-gcm",k,iv).setAuthTag(tag)
 const input=()=>fs.createReadStream(file,{start:12,end:size-17})
 await pipeline(input(),decrypt(),async function(stream){for await(const _ of stream){}})
 try{
 if((await db.listCollections().toArray()).length)throw Error("Restore target is not empty")
 let count=0,expected,collection,batch=[]
 async function flush(){if(batch.length){await collection.insertMany(batch);batch=[]}}
 await pipeline(input(),decrypt(),createGunzip(),async function(stream){
 for await(const line of createInterface({input:stream,crlfDelay:Infinity})){
 if(line.startsWith("{")){
 await flush()
 const header=JSON.parse(line)
 if(header.name){
 collection=await db.createCollection(header.name)
 if(header.indexes.length)await collection.createIndexes(header.indexes)
 }else expected=header.count
 }else{
 batch.push(BSON.deserialize(Buffer.from(line,"base64"),{promoteValues:false}))
 count++
 if(batch.length===100)await flush()
 }
 }
 })
 if(count!==expected)throw Error("Restore count mismatch")
 return {count,database:db.databaseName}
 }finally{await client.close()}
}
async function drill(){
 const {MongoMemoryReplSet}=require("mongodb-memory-server-core"),assert=require("node:assert/strict")
 const server=await MongoMemoryReplSet.create({replSet:{count:1}})
 const dir=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"ps-drill-"))
 const uri=server.getUri("ps_source"),target=server.getUri("ps_restore_drill")
 const c=new MongoClient(uri)
 try{
 process.env.BACKUP_KEY=crypto.randomBytes(32).toString("hex")
 const src=c.db().collection("ledger")
 await src.createIndex({id:1},{unique:true})
 await src.insertMany(Array.from({length:205},(_,id)=>({id,amount:id*105,stamp:new Date(0)})))
 const {file}=await snapshot(uri,dir)
 const bytes=fs.readFileSync(file);bytes[30]^=1;fs.writeFileSync(file+".bad",bytes)
 await assert.rejects(restore(target,file+".bad"))
 const r=await restore(target,file)
 const copy=c.db(r.database).collection("ledger")
 assert.deepEqual(await src.find().sort({id:1}).toArray(),await copy.find().sort({id:1}).toArray())
 assert.equal((await copy.indexes()).length,2)
 await assert.rejects(restore(target,file),/not empty/)
 return r
 }finally{await c.close();await server.stop();fs.rmSync(dir,{recursive:true,force:true})}
}
async function main(){
 if(process.argv[2]==="drill")return drill()
 if(process.argv[2]==="backup"&&process.env.MONGODB_URI&&process.env.BACKUP_DIR)return snapshot(process.env.MONGODB_URI,process.env.BACKUP_DIR)
 if(process.argv[2]==="restore"&&process.env.RESTORE_URI&&process.argv[3])return restore(process.env.RESTORE_URI,process.argv[3])
 throw Error("Choose drill, backup or restore with configured inputs")
}
main().then(console.log).catch(e=>{console.error(e.message);process.exitCode=1})
