export const addresses = {
    // HYG 1.0.0: API slots are populated by il2cpp_get_api_table (RVA 0xEE8C20).
    apis: {
        "il2cpp_domain_get": 0x26900,
        "il2cpp_domain_get_assemblies": 0xe0f790,
        "il2cpp_assembly_get_image": 0xe0f4d0,
        "il2cpp_image_get_name": 0xe10620,
        "il2cpp_image_get_class_count": 0xe106f0,
        "il2cpp_image_get_class": 0xe8d990,
        "il2cpp_class_from_type": 0xe8c8c0,
        "il2cpp_class_from_system_type": 0xe89990,
        "il2cpp_class_get_name": 0xe5a1f0,
        "il2cpp_class_get_namespace": 0x6cbb0,
        "il2cpp_class_get_fields": 0xe625c0,
        "il2cpp_class_get_interfaces": 0xe0f5a0,
        "il2cpp_class_get_methods": 0xee98f0,
        "il2cpp_field_get_name": 0xe8c9b0,
        "il2cpp_field_get_parent": 0xe8dfd0,
        "il2cpp_field_get_offset": 0xe8dfe0,
        "il2cpp_field_get_type": 0xe8dff0,
        "il2cpp_field_get_value_object": 0xe0fa90,
        "il2cpp_method_get_name": 0x6ccc0,
        "il2cpp_method_get_return_type": 0x6cc80,
        "il2cpp_method_get_param": 0xe0fda0,
        "il2cpp_thread_current": 0xe10010,
        "il2cpp_thread_attach": 0x40250,
        "il2cpp_thread_detach": 0x3d3b0,
        "il2cpp_runtime_invoke": 0xe29dd0,
        "il2cpp_object_new": 0xe3f1c0,
        "il2cpp_array_new": 0xe8c8b0,
        "il2cpp_gchandle_new": 0xe32330,
        "il2cpp_gchandle_free": 0x6bf20,
        "il2cpp_string_new_len": 0xe8d960,
        "il2cpp_type_get_object": 0x6cd20,
        "il2cpp_type_get_name": 0xe10210,
        "il2cpp_type_get_class_or_element_class": 0xe8d970,
        "il2cpp_free": 0xdf4b10,
        "il2cpp::vm::Class::FromTypeDefinition": 0xb450
    }
} as const;

export const target = Process.getModuleByName("GameAssembly.dll");
export const base = target.base;

// HYG_OS_Windows_1.0.0: first native type reference and its flags.
if (Process.platform !== "windows" || Process.arch !== "x64" || target.size !== 0x158a3000 ||
    !base.add(0x2ed3800).readPointer().equals(base.add(0x4a1d168)) || base.add(0x4a1d170).readU32() !== 0x001e0000) {
    throw new Error("GameAssembly.dll does not match HYG_OS_Windows_1.0.0");
}
