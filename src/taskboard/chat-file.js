import {fileTypeFromBuffer} from "file-type";
import {createHash} from "node:crypto";
import multer from "multer";
import {assert} from "../utils/errors.js";

export const chatUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:10*1024*1024,files:1,fields:2}});
export async function inspectChatFile(file){
 assert(file?.size>0,422,"Choose a file to attach.");
 const detected=await fileTypeFromBuffer(file.buffer);
 const mime=detected?.mime||(["text/plain","text/csv"].includes(file.mimetype)&&!file.buffer.includes(0)?file.mimetype:"");
 const allowed=new Set(["image/jpeg","image/png","image/webp","image/gif","image/avif","application/pdf",
 "application/vnd.openxmlformats-officedocument.wordprocessingml.document","application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","text/plain","text/csv"]);
 assert(allowed.has(mime),422,"Unsupported attachment type.");
 const name=file.originalname.replace(/[\\/\x00-\x1f]/g,"_").slice(0,240)||"attachment";
 return {name,mime,bytes:file.size,hash:createHash("sha256").update(file.buffer).digest("hex")};
}
