// Illustrative answers. Employees must enter their own answers.
const examples = [
"I have helped clear household furniture and bagged trash from rental properties.",
"I have collected bulky furniture, removed bagged waste and cleaned common areas.",
"I have used a hand truck, moving straps and a broom.",
"I helped clean shared areas at an apartment community.",
"I would like more training on safe lifting and waste sorting.",
"I would notify my supervisor as soon as possible and share my expected arrival time.",
"I would follow the call-out procedure and contact my supervisor promptly.",
"Residents and property managers rely on the scheduled service time.",
"I would check the updated route and confirm it with my supervisor.",
"I would follow the assigned order and report delays promptly.",
"I would confirm the pickup instructions and whether I have enough time and equipment.",
"I would review the work order, confirm the location and check the area for hazards.",
"I would compare the item with the work order and ask my supervisor if unsure.",
"I would leave uncertain belongings in place and ask for confirmation.",
"I would use appropriate equipment or request trained help.",
"I would report the issue and ask where approved disposal is available.",
"I would arrange a suitable vehicle or another approved trip.",
"I would stop, keep clear and report the material to my supervisor.",
"I would protect surfaces and clear a safe route before moving items.",
"I would check the area, collect equipment and document completion as required.",
"I have used protective gloves, safety footwear and safety glasses.",
"I would stop and request help or suitable lifting equipment.",
"I would keep clear and use the approved sharp-object procedure if trained.",
"I would stop work, keep others away and notify the supervisor.",
"I would ask them to stop and arrange a safer method.",
"I would check the loading area, vehicle capacity and approved restraints.",
"I would stop work, seek help and report the injury immediately.",
"I understand that hazardous waste requires authorization and appropriate training.",
"I have driven a company truck but would need training before towing.",
"I have used approved straps to secure furniture for transport.",
"I would check tires, lights, mirrors and any required inspection items.",
"I would report the fault and avoid driving until it is cleared.",
"I would stop in a safe place and have the load secured before continuing.",
"I would check the approved restraints and covers before departure.",
"I would stop using the equipment and report the damage.",
"I would stop, document the damage and notify my supervisor.",
"I would listen, report the concern and confirm the work order before taking action.",
"I would check with my supervisor before removing anything extra.",
"I would explain that I need to verify the work order and contact my supervisor.",
"A clean area helps keep access clear and reduces hazards.",
"I would report the extra trash and request instructions.",
"I would work carefully, keep paths clear and watch for people and pets.",
"I can open assignments and check instructions on my phone.",
"I can take photos when authorized and follow privacy instructions.",
"I would include the location, work completed, issues and required photos.",
"I would report the reason promptly and ask for next steps.",
"I would record the location and report it through the approved channel.",
"I would contact the designated backup and pause unsafe work.",
];
const scenarios = [
"I would leave it in place until the supervisor confirms authorization.",
"I would assess the route and request trained help and appropriate equipment.",
"I would keep clear and report the containers without opening them.",
"I would stop, report the damage and document it according to policy.",
"I would notify my supervisor of the delay and request instructions.",
"I would keep the materials secure and ask for an approved disposal option.",
"I would listen, avoid making promises and notify my supervisor.",
"I would not drive until the load can be secured safely.",
];
export function onboardingExample(q) {
 if (typeof q.example === "string" && q.example.trim()) return q.example.trim();
 const match = /^q[2-8]-(\d+)$/.exec(q.id);
 if (match) return examples[Number(match[1])-1] || "Describe your own experience or what you would do.";
 const scenario = /^scenario-(\d+)$/.exec(q.id);
 if (scenario) return scenarios[Number(scenario[1])-1] || "Describe the steps you would take.";
 if (q.id === "acknowledgment") return "I understand the safety and reporting requirements. [Your full name]";
 return "For example, describe your own experience or the steps you would take.";
}
export const withExamples = questions => questions.map(q=>({...q,example:onboardingExample(q)}));
