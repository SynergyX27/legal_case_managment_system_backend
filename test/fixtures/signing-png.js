import { deflateSync } from "node:zlib";
export function png() {
  const crc=b=>{let c=0xffffffff;for(const v of b){c^=v;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);}return (c^0xffffffff)>>>0;};
  const chunk=(tag,data)=>{const t=Buffer.from(tag), size=Buffer.alloc(4), sum=Buffer.alloc(4);
    size.writeUInt32BE(data.length);sum.writeUInt32BE(crc(Buffer.concat([t,data])));return Buffer.concat([size,t,data,sum]);};
  const ih=Buffer.alloc(13);ih.writeUInt32BE(2,0);ih.writeUInt32BE(1,4);ih[8]=8;ih[9]=6;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",ih),
    chunk("IDAT",deflateSync(Buffer.from([0,0,0,0,255,0,0,0,255]))),chunk("IEND",Buffer.alloc(0))]);
}
