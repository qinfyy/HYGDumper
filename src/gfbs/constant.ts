export const gfbsConstant = {
    image: "FlatBuffers.dll",
    contract: "Google.FlatBuffers.IFlatbufferObject",
    table: "Google.FlatBuffers.Table",
    struct: "Google.FlatBuffers.Struct",
    buffer: "Google.FlatBuffers.IByteBuffer",
    byteBuffer: "Google.FlatBuffers.ByteBuffer",
    encryption: "Google.FlatBuffers.Encryption",
    builder: "Google.FlatBuffers.FlatBufferBuilder",
    // HYG 1.0.0: the external writer passes its EndTable result to BActivityBannerCfg::__init.
    externalWriters: [{ writer: 0xc7f5830, initializer: 0x7316560 }]
} as const;
