import test from "node:test";
import assert from "node:assert/strict";

import { roleProfiles } from "../src/services/role-profiles.js";
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgresql://test:test@localhost/test";
process.env.SESSION_SECRET = "test-secret-0123456789-abcdefghijklmnopqrstuvwxyz";
process.env.APP_ENCRYPTION_KEY = "a".repeat(64);
process.env.APP_ORIGIN = "http://localhost:8080";
process.env.DROPBOX_REDIRECT_URI = "http://localhost:8080/api/integrations/dropbox/callback";
const { validateAssignments } = await import("../src/models/case.model.js");
const { prepareImport } = await import("../src/services/case-import.service.js");

const db = { async query(sql, args) {
  if (sql.includes("legalflow.clients")) return { rowCount: args[0] === "client" ? 1 : 0 };
  const [id, role] = args;
  return { rowCount: ({ staff: "staff", manager: "manager", other: "manager" })[id] === role ? 1 : 0 };
}};
test("case manager and staff may be independently assigned", async () => {
  await validateAssignments({ clientId: "client", staffId: "staff", managerId: "other" }, {role:"owner"}, db);
  await assert.rejects(validateAssignments({clientId:"client",staffId:"staff",managerId:"staff"},{role:"owner"},db));
  await assert.rejects(validateAssignments({clientId:"client",staffId:"staff",managerId:"other"},{role:"manager",id:"manager"},db));
});
test("staff preset has limited permissions and can be customized", () => {
  const profile = roleProfiles.find(p => p.id === "office_staff");
  assert.equal(profile.baseRole, "staff");
  assert.equal(profile.defaults["cases.update_progress"], true);
  assert.equal(profile.defaults["cases.view_all"], false);
  assert.notEqual(profile.defaults["users.manage"], true);
});
test("import accepts a manager independent of the staff member", () => {
  const users = [
    {id:"staff",name:"Staff",role:"staff",status:"Active",manager_id:"manager"},
    {id:"other",name:"Other",role:"manager",status:"Active"}
  ];
  const rows = prepareImport([{rowNumber:2,number:"A-1",residentName:"Tenant",managerId:"other"}],
    {clientId:"client",staffId:"staff"}, {role:"owner"}, [{id:"client",name:"Client"}], users, [], []);
  assert.equal(rows[0].case?.managerId, "other", JSON.stringify(rows));
  assert.equal(rows[0].case?.staffId, "staff");
});
