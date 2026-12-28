import test from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PDFDocument, PDFName } from "pdf-lib";
import { png } from "./fixtures/signing-png.js";

test("email link opens a document and completes it once",async()=>{
  const db=await PGlite.create(), socket=new PGLiteSocketServer({db,host:"127.0.0.1",port:0});
  await socket.start();
  Object.assign(process.env,{NODE_ENV:"test",DATABASE_URL:"postgresql://test:test@127.0.0.1:"+socket.getServerConn().split(":").at(-1)+"/test",
    DB_SSL_MODE:"disable",DB_POOL_MAX:"1",SESSION_SECRET:"test-secret-0123456789-abcdefghijklmnopqrstuvwxyz",
    APP_ENCRYPTION_KEY:"a".repeat(64),APP_ORIGIN:"http://localhost:8080",
    DROPBOX_REDIRECT_URI:"http://localhost:8080/api/integrations/dropbox/callback",
    SMTP_ENABLED:"true",SMTP_HOST:"localhost",SMTP_USER:"test",SMTP_PASSWORD:"test",MAIL_FROM:"test@example.com"});
  const {pool}=await import("../src/config/database.js");
  const {migrate}=await import("../scripts/migrate.js");
  const {createApp}=await import("../src/app.js");
  const {createUserRecord}=await import("../src/controllers/auth.controller.js");
  const {smtpTransport}=await import("../src/services/email.service.js");
  let mail,server;
  smtpTransport().sendMail=async message=>{mail=message;return {accepted:[message.to],rejected:[]};};
  try {
    await migrate();
    const create=(username,role)=>createUserRecord({name:username,email:username+"@test.invalid",username,
      password:"Test-password-12345",role},{role:"owner"});
    await create("owner","owner");await create("customer","customer");
    server=createApp().listen(0,"127.0.0.1");await new Promise(r=>server.once("listening",r));
    const base="http://127.0.0.1:"+server.address().port+"/api",origin="http://localhost:8080";
    function client(){
      let cookie="",csrf="";
      return async(path,method="GET",body,extra={})=>{
        const form=body instanceof FormData;
        const r=await fetch(base+path,{method,headers:{Origin:origin,...(cookie?{Cookie:cookie}:{}),
          ...(csrf?{"X-CSRF-Token":csrf}:{}),...(body&&!form?{"Content-Type":"application/json"}:{}),...extra},
          body:body?(form?body:JSON.stringify(body)):undefined});
        if(r.headers.get("set-cookie"))cookie=r.headers.get("set-cookie").split(";")[0];
        const data=r.headers.get("content-type")?.includes("json")?await r.json():await r.arrayBuffer();
        if(data?.csrfToken)csrf=data.csrfToken;
        return {status:r.status,data};
      };
    }
    const office=client(),customer=client();
    for(const [c,identity] of [[office,"owner"],[customer,"customer"]]){
      await c("/auth/session");
      assert.equal((await c("/auth/login","POST",{identity,password:"Test-password-12345"})).status,200);
      const terms=(await c("/moderation/terms")).data;
      assert.equal((await c("/moderation/terms","POST",{version:terms.version,accepted:true})).status,200);
    }
    const doc=await PDFDocument.create(),page=doc.addPage([612,792]),field=doc.getForm().createTextField("Signature");
    field.addToPage(page,{x:50,y:80,width:190,height:48});field.acroField.dict.set(PDFName.of("FT"),PDFName.of("Sig"));
    const form=new FormData();form.append("file",new Blob([new Uint8Array(await doc.save({updateFieldAppearances:false}))],{type:"application/pdf"}),"Agreement.pdf");
    form.append("email","customer@test.invalid");form.append("title","Agreement");
    const sent=await office("/signing/send","POST",form);assert.equal(sent.status,201);
    assert.equal(mail.to,"customer@test.invalid");
    const token=new URL(mail.text.match(/http[^\s]+/)[0]).hash.slice(1),headers={"X-Signing-Token":token};
    const guest=client();
    assert.equal((await guest("/public/signing")).status,404);
    assert.equal((await guest("/public/signing","GET",undefined,headers)).data.fields.length,1);
    assert.equal((await customer("/signing/inbox")).data.requests[0].id,sent.data.id);
    const payload={name:"Customer Name",consent:true,signature:"data:image/png;base64,"+png().toString("base64")};
    assert.equal((await guest("/public/signing/complete","POST",payload,headers)).status,200);
    assert.equal((await guest("/public/signing/complete","POST",payload,headers)).status,409);
    const signed=await office("/signing/sent/"+sent.data.id+"/pdf");
    assert.equal(signed.status,200);assert.equal((await PDFDocument.load(signed.data)).getForm().getFields().length,0);
    assert.equal((await customer("/signing/inbox")).data.requests[0].status,"completed");
  } finally {
    if(server)await new Promise(r=>server.close(r));
    await pool.end();await socket.stop();await db.close();
  }
});
