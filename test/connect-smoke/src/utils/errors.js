export function assert(c,status,message){if(!c)throw Object.assign(new Error(message),{status});}
