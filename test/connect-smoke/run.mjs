import {mkdirSync,copyFileSync,rmSync} from "node:fs";
import {fileURLToPath} from "node:url";
const folder=new URL("./src/connect/",import.meta.url);
mkdirSync(folder,{recursive:true});
for(const file of ["routes.js","policy.js"])copyFileSync(new URL("../../src/connect/"+file,import.meta.url),new URL(file,folder));
try{await import("./test.mjs");}finally{rmSync(fileURLToPath(folder),{recursive:true,force:true});}
