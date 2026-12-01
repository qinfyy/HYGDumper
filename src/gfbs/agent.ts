import { gfbs } from "./index.js";

const abc = { gfbs };
(globalThis as typeof globalThis & { abc: typeof abc }).abc = abc;
rpc.exports = { gfbsclasses: gfbs.classes, gfbsprobe: gfbs.probe, dumpfbs: gfbs.dump, dumpfbsall: gfbs.dumpAll };
