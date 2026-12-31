import {mkdirSync,copyFileSync,rmSync} from "node:fs";
import {fileURLToPath} from "node:url";
const folder=new URL("./src/connect/",import.meta.url);
mkdirSync(folder,{recursive:true});
for(const file of ["routes.js","policy.js"])copyFileSync(new URL("../../src/connect/"+file,import.meta.url),new URL(file,folder));
const validator=new URL("./src/taskboard/",import.meta.url);
mkdirSync(validator,{recursive:true});
copyFileSync(new URL("../../src/taskboard/chat-file.js",import.meta.url),new URL("chat-file.js",validator));
try{await import("./test.mjs");}finally{rmSync(fileURLToPath(folder),{recursive:true,force:true});rmSync(fileURLToPath(validator),{recursive:true,force:true});}
