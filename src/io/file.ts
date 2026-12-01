const createDirectory = new SystemFunction(Process.getModuleByName("kernel32.dll").getExportByName("CreateDirectoryW"), "int", ["pointer", "pointer"]);

function ensureDirectory(directory: string): void {
    const name = Memory.allocUtf16String(directory);
    let result = createDirectory(name, NULL) as WindowsSystemFunctionResult<number>;
    if (!result.value && result.lastError === 3) {
        const separator = Math.max(directory.lastIndexOf("\\"), directory.lastIndexOf("/"));
        if (separator > 0 && !/^[A-Za-z]:$/.test(directory.slice(0, separator))) {
            ensureDirectory(directory.slice(0, separator));
            result = createDirectory(name, NULL) as WindowsSystemFunctionResult<number>;
        }
    }
    if (!result.value && result.lastError !== 183) throw new Error("Cannot create directory " + directory + ": Win32 error " + result.lastError);
}

export function openOutputFile(path: string, mode: "w" | "wb" = "w"): File {
    const separator = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
    if (separator > 0) ensureDirectory(path.slice(0, separator));
    return new File(path, mode);
}
