const files=new Map();
export async function uploadReservedFile(path,buffer){files.set(path,Buffer.from(buffer));}
export async function downloadFile(path){return new Response(files.get(path)).body;}
