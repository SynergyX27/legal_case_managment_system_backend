export async function getCrewPayDefaults(db){
 return (await db.query("SELECT pay FROM legalflow.crew_creation_defaults WHERE id=true")).rows[0].pay;
}
// Fill null fields only. Explicit zeroes and false values are retained.
export async function applyCrewPayDefaults(db,member){
 const p=await getCrewPayDefaults(db);
 await db.query(`INSERT INTO legalflow.field_rates(member,hourly,mileage,paid_drive,paid_break,mpg,gallon)
 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(member) DO UPDATE SET
 hourly=COALESCE(legalflow.field_rates.hourly,excluded.hourly),
 mileage=COALESCE(legalflow.field_rates.mileage,excluded.mileage),
 mpg=COALESCE(legalflow.field_rates.mpg,excluded.mpg),gallon=COALESCE(legalflow.field_rates.gallon,excluded.gallon)`,
 [member,p.hourly,p.mileage,p.paidDrive,p.paidBreak,p.mpg??null,p.gallon??null]);
}

export async function initializeCrewRank(db,member){
 const p=await getCrewPayDefaults(db);
 await db.query("INSERT INTO legalflow.crew_standing(member,rank) VALUES($1,$2) ON CONFLICT(member) DO UPDATE SET rank=excluded.rank",[member,p.rank||"C1"]);
}
