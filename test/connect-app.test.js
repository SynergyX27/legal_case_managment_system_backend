import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

test("Connect via real app: route mounting, authorized board creation, private sender identity, attachments and assignment history", async () => {
  const db = await PGlite.create();
  const folder = new URL("../migrations/", import.meta.url);
  for (const f of (await readdir(folder))
    .filter((x) => x.endsWith(".sql") && !x.startsWith("063_"))
    .sort())
    await db.exec(await readFile(new URL(f, folder), "utf8"));
  await db.exec(`
 INSERT INTO legalflow.users(id,name,email,username,password_hash,role,status,permissions) VALUES
 ('o','Owner','o@test.invalid','o','test','owner','Active','{}'),
 ('m','Manager','m@test.invalid','m','test','manager','Active','{"cases.edit":true,"connect.manage":true}'),
 ('review','Reviewer','review@test.invalid','review','test','manager','Active','{"moderation.manage":true}'),
 ('other','Other','other@test.invalid','other','test','manager','Active','{}'),
 ('c','Crew','c@test.invalid','c','test','crew','Active','{}'),
 ('d','Other Crew','d@test.invalid','d','test','crew','Active','{}'),
 ('s','Staff','s@test.invalid','s','test','staff','Active','{"chat.use":true}'),
 ('t','Team','t@test.invalid','t','test','staff','Active','{"chat.use":true}');
 INSERT INTO legalflow.crew_profiles(user_id,manager_id) VALUES('c','m'),('d','other');
 INSERT INTO legalflow.clients(id,data) VALUES('client','{"name":"Test client"}');
 INSERT INTO legalflow.cases(id,number,client_id,staff_id,manager_id,data) VALUES('case','A-1','client','s','m','{}');
 INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('job','case','{"title":"Service","status":"Scheduled","leadId":"c"}');
 INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('job','c'),('job','d');
 `);
  // Simulate a previously deployed database, including legacy private and shared history.
  await db.query("INSERT INTO legalflow.task_messages(assignment_id,member_id,user_id,client_id,body,sent_at) VALUES ('job',NULL,'m',$1,'Historic public message','2026-01-01'),('job','c','m',$2,'Historic private message','2026-01-02')",[randomUUID(),randomUUID()]);
  await db.exec(await readFile(new URL("063_unified_assignment_connect.sql",folder),"utf8"));
  const copied=await db.query("SELECT body,source_task_message_id FROM legalflow.connect_messages WHERE source_task_message_id IS NOT NULL");
  assert.equal(copied.rows.length,1);assert.equal(copied.rows[0].body,"Historic public message");
  const socket = new PGLiteSocketServer({ db, host: "127.0.0.1", port: 0 });
  await socket.start();
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL:
      "postgresql://test:test@127.0.0.1:" +
      socket.getServerConn().split(":").at(-1) +
      "/test",
    DB_SSL_MODE: "disable",
    DB_POOL_MAX: "1",
    SESSION_SECRET: "test-content-safety-0123456789-abcdefghijklmnopqrstuvwxyz",
    APP_ENCRYPTION_KEY: "a".repeat(64),
    APP_ORIGIN: "http://localhost:8080",
    DROPBOX_REDIRECT_URI: "http://localhost:8080/callback",
    TWILIO_SMS_ENABLED: "false",
    DROPBOX_APP_KEY:"test-app",DROPBOX_APP_SECRET:"test-secret",DROPBOX_REFRESH_TOKEN:"test-refresh",
  });
  const { pool } = await import("../src/config/database.js");
  const { createApp } = await import("../src/app.js");
  const { issueMobileSession } =
    await import("../src/services/mobile-auth.service.js");
  const { findUser } = await import("../src/models/user.model.js");
  let server;
  const originalFetch=globalThis.fetch,files=new Map();
  let uploads=0;
  globalThis.fetch=async(url,options)=>{
    if(String(url)==="https://api.dropboxapi.com/oauth2/token")return Response.json({access_token:"fake",expires_in:3600});
    if(String(url).startsWith("https://content.dropboxapi.com/2/")){
      const path=JSON.parse(options.headers["Dropbox-API-Arg"]).path;
      if(String(url).endsWith("/files/upload")){uploads++;files.set(path,Buffer.from(options.body));return Response.json({name:"test"});}
      if(String(url).endsWith("/files/download"))return files.has(path)?new Response(files.get(path)):Response.json({error_summary:"not_found"},{status:409});
      throw new Error("Unexpected Dropbox request in test");
    }
    return originalFetch(url,options);
  };
  try {
    const tokens = {};
    for (const u of ["o", "m", "review", "other", "c", "d", "s", "t"])
      tokens[u] = (await issueMobileSession(await findUser(u))).token;
    server = createApp().listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const call = async (u, path, method = "GET", body) => {
      const form = body instanceof FormData;
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/api${path}`,
        {
          method,
          headers: {
            ...(u ? { Authorization: "Bearer " + tokens[u] } : {}),
            ...(!form ? { "Content-Type": "application/json" } : {}),
          },
          body:
            body === undefined ? undefined : form ? body : JSON.stringify(body),
        },
      );
      return {
        status: response.status,
        data: await response.json().catch(() => null),
      };
    };
    const expect = async (p, status) => {
      const r = await p;
      assert.equal(r.status, status, JSON.stringify(r.data));
      return r.data;
    };
    const terms = await expect(call(null, "/terms-of-use"), 200);
    for(const u of ["o","m","c","d"])await expect(call(u,"/moderation/terms","POST",{version:terms.version,accepted:true}),200);
    assert((await expect(call("o","/connect/admin/users"),200)).some(u=>u.id==="c"));
    await expect(call("c","/connect/admin/users"),403);
    await expect(call("other","/connect/admin/boards"),403);
    const board=await expect(call("m","/connect/admin/boards","POST",{name:"COX - GA",kind:"crew",direction:"two_way"}),201);
    await expect(call("m","/connect/admin/boards/"+board.id+"/members","PUT",{staff:["m"],participants:["c","d"]}),200);
    const mine=await expect(call("c","/connect/threads"),200), other=await expect(call("d","/connect/threads"),200);
    const chat=mine.items.find(x=>x.kind==="board"), site=mine.items.find(x=>x.kind==="site");
    assert(chat&&site&&mine.items.some(x=>x.kind==="status"));
    assert(!other.items.some(x=>x.id===chat.id));
    const msg="/connect/threads/"+chat.id+"/messages";
    await expect(call("m",msg,"POST",{clientId:randomUUID(),body:"Private management test"}),201);
    assert.equal((await expect(call("c",msg),200)).messages[0].authorName,"Compliance");
    await expect(call("d",msg),404);
    const attachmentPath="/connect/threads/"+chat.id+"/attachment",fileClientId=randomUUID();
    const form=(id=fileClientId,contents="A private file",mime="text/plain",name="note.txt")=>{const form=new FormData();form.append("clientId",id);form.append("body","");form.append("file",new Blob([contents],{type:mime}),name);return form;};
    const attached=await expect(call("m",attachmentPath,"POST",form()),201);
    assert.equal((await expect(call("m",attachmentPath,"POST",form()),201)).id,attached.id);
    assert.equal(uploads,1);
    await expect(call("m",attachmentPath,"POST",form(fileClientId,"Changed bytes")),409);
    await expect(call("m",msg,"POST",{clientId:fileClientId,body:"note.txt"}),409);
    const history=await expect(call("c",msg),200);
    const attachedMessage=history.messages.find(m=>m.id===attached.id);
    assert.deepEqual(attachedMessage.attachment,{name:"note.txt",mime:"text/plain",bytes:14});
    assert.equal(attachedMessage.authorName,"Compliance");
    const download=msg+"/"+attached.id+"/attachment";
    const fetchFile=(u,path=download)=>fetch("http://127.0.0.1:"+server.address().port+"/api"+path,{headers:{Authorization:"Bearer "+tokens[u]}});
    const downloaded=await fetchFile("c");assert.equal(downloaded.status,200);assert.equal(await downloaded.text(),"A private file");
    assert.equal((await fetchFile("d")).status,404);
    await expect(call("d",attachmentPath,"POST",form(randomUUID())),404);
    await expect(call("m",attachmentPath,"POST",form(randomUUID(),"<html>no</html>","text/html","bad.html")),422);
    await pool.query("INSERT INTO legalflow.content_user_blocks(blocker_id,blocked_id) VALUES('c','m')");
    assert.equal((await fetchFile("c")).status,404);
    await pool.query("DELETE FROM legalflow.content_user_blocks WHERE blocker_id='c' AND blocked_id='m'");
    await expect(call("c","/connect/threads/"+chat.id+"/reports","POST",{messageId:attached.id,reason:"Test attachment report"}),201);
    const reports=await expect(call("o","/connect/admin/reports"),200);
    await expect(call("o","/connect/admin/reports/"+reports[0].id+"/resolve","POST",{resolution:"hidden"}),200);
    assert.equal((await fetchFile("c")).status,404);
    const status=mine.items.find(x=>x.kind==="status");
    await expect(call("c","/connect/threads/"+status.id+"/attachment","POST",form(randomUUID())),403);

    // Existing persisted manual broadcasts must appear once each, never as one row per crew.
    const announcementId=randomUUID();
    const announcement={clientId:announcementId,body:"Old office announcement",allCrew:true};
    assert.equal((await expect(call("m","/connect/admin/announcements","POST",announcement),201)).recipientCount,2);
    await expect(call("m","/connect/admin/announcements","POST",announcement),201);
    await expect(call("o","/connect/admin/announcements","POST",{clientId:randomUUID(),body:"New targeted announcement",recipients:["c"]}),201);
    await pool.query("INSERT INTO legalflow.connect_messages(thread_id,client_id,body,author_role) VALUES($1,$2,'Automatic system notification','system')",[status.id,randomUUID()]);
    const archive=await expect(call("o","/connect/admin/announcements"),200);
    assert.equal(archive.items.length,2);
    assert.equal(archive.items[0].body,"New targeted announcement");
    assert.equal(archive.items[1].body,"Old office announcement");
    assert.equal(archive.items[1].recipientCount,2);
    assert.equal(archive.items[1].senderName,"Manager");
    assert.equal((await expect(call("m","/connect/admin/announcements?q=Old%20office"),200)).items.length,1);
    const page=await expect(call("o","/connect/admin/announcements?limit=1"),200);
    assert.equal(page.hasMore,true);
    assert.equal((await expect(call("o","/connect/admin/announcements?limit=1&offset="+page.nextOffset),200)).items[0].body,"Old office announcement");
    for(const u of ["c","d","other","s","review"])await expect(call(u,"/connect/admin/announcements"),403);
    assert((await expect(call("c","/connect/threads/"+status.id+"/messages"),200)).messages.some(m=>m.body==="Old office announcement"));

    // Unified site: same thread ID for office and crew, one group card per assignment.
    const groupCards=await expect(call("o","/connect/site-groups"),200);
    assert.equal(groupCards.items.filter(g=>g.id==="job").length,1);
    const crewChannels=await expect(call("c","/connect/assignments/job/channels"),200);
    const officeChannels=await expect(call("m","/connect/assignments/job/channels"),200);
    assert.equal(crewChannels.group.id,site.id);
    assert.equal(officeChannels.group.id,site.id);
    await expect(call("other","/connect/assignments/job/channels"),404);
    await expect(call("s","/connect/assignments/job/channels"),404);
    const groupPath="/connect/threads/"+site.id+"/messages";
    await expect(call("m",groupPath,"POST",{clientId:randomUUID(),body:"One shared group message"}),201);
    const sharedHistory=(await expect(call("c",groupPath),200)).messages;
    assert.equal(sharedHistory[0].body,"Historic public message");
    assert(sharedHistory.some(x=>x.body==="One shared group message"));
    assert(!sharedHistory.some(x=>x.body==="Historic private message"));
    await expect(call("other",groupPath),404);
    const oldPrivate="/taskboard/assignments/job/private/c/messages";
    await expect(call("m",oldPrivate,"POST",{clientId:randomUUID(),body:"Legacy private conversation"}),200);
    assert((await expect(call("c",oldPrivate),200)).messages.some(x=>x.body==="Historic private message"));
    assert((await expect(call("c",oldPrivate),200)).messages.some(x=>x.body==="Legacy private conversation"));
    await expect(call("d",oldPrivate),403);
    assert(!(await expect(call("d",groupPath),200)).messages.some(x=>x.body==="Legacy private conversation"));
    const single=await pool.query("INSERT INTO legalflow.task_assignments(id,case_id,data) VALUES('single','case','{\"title\":\"Single crew service\",\"status\":\"Scheduled\"}')");
    await pool.query("INSERT INTO legalflow.task_crew(assignment_id,user_id) VALUES('single','c')");
    assert((await expect(call("c","/connect/assignments/single/channels"),200)).group);
    assert.equal((await expect(call("c","/connect/site-groups"),200)).items.length,2);
    assert.equal((await expect(call("d","/connect/site-groups"),200)).items.length,1);
    const peers=await expect(call("c","/connect/assignments/job/peers"),200);
    assert(peers.some(x=>x.id==="d"));
    const wt=await expect(call("c","/connect/assignments/job/walkie","POST",{peerId:"d"}),201);
    const privateMsg="/connect/threads/"+wt.id+"/messages";
    await expect(call("c",privateMsg,"POST",{clientId:randomUUID(),body:"Private site message"}),201);
    const walkieUpload="/connect/threads/"+wt.id+"/attachment";
    const photo=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+W0kUAAAAASUVORK5CYII=","base64");
    const photoId=randomUUID(),photoForm=new FormData();photoForm.append("clientId",photoId);photoForm.append("file",new Blob([photo],{type:"image/png"}),"test.png");
    const uploadedPhoto=await expect(call("c",walkieUpload,"POST",photoForm),201);
    const photoPath=privateMsg+"/"+uploadedPhoto.id+"/attachment";
    assert.equal((await expect(call("d",privateMsg),200)).messages.at(-1).attachment.mime,"image/png");

    await pool.query("UPDATE legalflow.task_assignments SET data=jsonb_set(data,'{status}',to_jsonb($1::text)) WHERE id='job'",["Completed"]);
    assert.equal((await expect(call("m","/connect/assignments/job/channels"),200)).walkies.length,0);
    assert.equal((await expect(call("c","/connect/assignments/job/channels"),200)).walkies.length,1);
    await expect(call("m",privateMsg),404);
    assert.equal((await expect(call("m",groupPath),200)).canSend,false);
    await expect(call("m",groupPath,"POST",{clientId:randomUUID(),body:"Closed group"}),403);
    assert.equal((await expect(call("m",oldPrivate),200)).canSend,false);
    await expect(call("c",oldPrivate,"POST",{clientId:randomUUID(),body:"Closed legacy private"}),403);
    await expect(call("c",oldPrivate+"/attachment","POST",form(randomUUID())),403);
    await pool.query("DELETE FROM legalflow.task_crew WHERE assignment_id='job' AND user_id='c'");
    assert((await expect(call("c",oldPrivate),200)).messages.some(x=>x.body==="Legacy private conversation"));
    assert((await expect(call("c","/connect/site-groups"),200)).items.some(g=>g.id==="job"));
    assert.equal((await expect(call("d",privateMsg),200)).canSend,false);
    await expect(call("d",privateMsg,"POST",{clientId:randomUUID(),body:"Not allowed"}),403);
    await expect(call("d",walkieUpload,"POST",form(randomUUID())),403);
    const closedDownload=await fetchFile("d",photoPath);assert.equal(closedDownload.status,200);
    assert.deepEqual(Buffer.from(await closedDownload.arrayBuffer()),photo);

  } finally {
    globalThis.fetch=originalFetch;
    if (server) await new Promise((r) => server.close(r));
    await pool.end();
    await socket.stop();
    await db.close();
  }
});
