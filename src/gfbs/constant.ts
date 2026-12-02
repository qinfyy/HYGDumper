export const gfbsConstant = {
    image: "FlatBuffers.dll",
    contract: "Google.FlatBuffers.IFlatbufferObject",
    table: "Google.FlatBuffers.Table",
    struct: "Google.FlatBuffers.Struct",
    buffer: "Google.FlatBuffers.IByteBuffer",
    byteBuffer: "Google.FlatBuffers.ByteBuffer",
    encryption: "Google.FlatBuffers.Encryption",
    builder: "Google.FlatBuffers.FlatBufferBuilder",
    stringOffset: "Google.FlatBuffers.StringOffset",
    vectorOffset: "Google.FlatBuffers.VectorOffset",
    objectOffset: "Google.FlatBuffers.Offset<",
    // HYG 1.0.0: the external writer passes its EndTable result to BActivityBannerCfg::__init.
    externalWriters: [{ writer: 0xc7f5830, initializer: 0x7316560 }]
} as const;

export const maxTableSlots = 32765;

export function flatSlotId(offset: number | undefined): number | undefined {
    if (offset === undefined || offset < 4 || offset % 2 || offset >= 4 + maxTableSlots * 2) return undefined;
    return (offset - 4) / 2;
}
