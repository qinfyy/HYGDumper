import { gfbs } from "./index.js";

const hyg = { gfbs };
(globalThis as typeof globalThis & { hyg: typeof hyg }).hyg = hyg;
rpc.exports = { gfbsclasses: gfbs.classes, gfbsprobe: gfbs.probe, dumpfbs: gfbs.dump, dumpfbsall: gfbs.dumpAll };
