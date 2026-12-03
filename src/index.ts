import { hyg, installAgent } from "./agent.js";
//import { dump, dumpStatus } from "./dumper.js";

installAgent();
setImmediate(() => {
    // if (!dumpStatus().active && !dumpStatus().result) {
    //     dump().catch(error => send({ event: "dump-error", error: String(error) }));
    // }
    const { active, result } = hyg.gpb.status();
    if (active || result) return;
    hyg.gpb.dumpAll().catch(error => send({ event: "proto-error", error: String(error) }));
});
