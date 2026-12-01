export const gpbConstant = {
    images: ["Assembly-Common.dll", "Assembly-CSharp.dll"],
    protobufImage: "Google.Protobuf.dll",
    messageInterface: "Google.Protobuf.IMessage",
    fileDescriptor: "Google.Protobuf.Reflection.FileDescriptor",
    messageDescriptor: "Google.Protobuf.Reflection.MessageDescriptor",
    // HYG 1.0.0: FileDescriptor::get_Proto and MessageDescriptor::get_Proto.
    fileProto: { type: "Google.Protobuf.Reflection.FileDescriptorProto", rva: 0x13c6b400 },
    messageProto: { type: "Google.Protobuf.Reflection.DescriptorProto", rva: 0x13c6e420 },
    // HYG 1.0.0: FileDescriptor::.ctor (0x13C6C5F0) writes <SerializedData>k__BackingField.
    serializedDataOffset: 0x30,
    maxDescriptorSize: 16 * 1024 * 1024
} as const;
