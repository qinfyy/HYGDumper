export const gpbConstant = {
    images: ["Assembly-Common.dll", "Assembly-CSharp.dll"],
    protobufImage: "Google.Protobuf.dll",
    messageInterface: "Google.Protobuf.IMessage",
    fileDescriptor: "Google.Protobuf.Reflection.FileDescriptor",
    messageDescriptor: "Google.Protobuf.Reflection.MessageDescriptor",
    // HYG 1.0.0: FileDescriptor::.ctor (0x13C6C5F0) and DescriptorBase getters (0x13C9A930 / 0x13C9A910).
    file: { serializedData: 0x30, dependencies: 0x40 },
    message: { file: 0x10, fullName: 0x18 },
    maxDescriptorSize: 16 * 1024 * 1024
} as const;
