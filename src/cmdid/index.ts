function unsupported(): never {
    throw new Error("CmdId registry is not recovered for HYG_OS_Windows_1.0.0");
}

export const cmdid = { dump: unsupported, probe: unsupported, registries: unsupported };
