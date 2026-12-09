import { z } from "zod";
import { assert } from "../utils/errors.js";
export const propertyTask = z.enum(["SET-1","SET-2","TRA","VAL","LOC"]);
export function assignPropertyTask(data, crew, kind, expected, member) {
  const duties = {...data.duties};
  assert((duties[kind]?.member ?? null) === expected,409,"Task changed. Refresh the assignment.");
  if(member){
    assert(crew.includes(member),422,"Choose someone assigned to this service.");
    const other = kind==="SET-1"?"SET-2":kind==="SET-2"?"SET-1":null;
    assert(!other || duties[other]?.member!==member,422,"Choose different photographers for the two setout tasks.");
    const previous=duties[kind];
    duties[kind]=previous?.member===member?previous:{...previous,member,submitted:undefined};
  } else delete duties[kind];
  return duties;
}
