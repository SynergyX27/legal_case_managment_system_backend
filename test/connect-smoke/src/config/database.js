import {PGlite} from "@electric-sql/pglite";
export const pool=new PGlite();
export const transaction=fn=>pool.transaction(fn);
