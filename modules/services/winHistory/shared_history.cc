#include <napi.h>
#include <windows.h>
#include <cstring>
#include <vector>

namespace {
// A read handle with FILE_SHARE_DELETE can keep seeing the old inode. Do not
// close other handles, clear read-only attributes, or displace a data writer.
struct File {
    HANDLE h;
    File(const std::u16string& path, DWORD access) : h(CreateFileW(
        reinterpret_cast<LPCWSTR>(path.c_str()), access, FILE_SHARE_READ | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)) {}
    ~File() { if (h != INVALID_HANDLE_VALUE) CloseHandle(h); }
    bool regular() const {
        BY_HANDLE_FILE_INFORMATION info{};
        return h != INVALID_HANDLE_VALUE && GetFileInformationByHandle(h, &info) &&
            !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_READONLY));
    }
};

class Publish : public Napi::AsyncWorker {
    std::u16string src, dst;
    Napi::Promise::Deferred result;
    bool done = false;
public:
    explicit Publish(const Napi::CallbackInfo& args) : Napi::AsyncWorker(args.Env()),
        src(args[0].As<Napi::String>().Utf16Value()), dst(args[1].As<Napi::String>().Utf16Value()),
        result(Napi::Promise::Deferred::New(args.Env())) {}
    Napi::Promise promise() { return result.Promise(); }
    void Execute() override {
        if (src.empty() || dst.empty() || src.size() > 32767 || dst.size() > 32767 ||
            src.find(u'\0') != src.npos || dst.find(u'\0') != dst.npos) return;
        File from(src, DELETE | FILE_READ_ATTRIBUTES), old(dst, GENERIC_READ);
        if (!from.regular() || !old.regular()) return;
        const DWORD bytes = static_cast<DWORD>(dst.size() * sizeof(WCHAR));
        std::vector<BYTE> storage(sizeof(FILE_RENAME_INFO) + bytes);
        auto* info = reinterpret_cast<FILE_RENAME_INFO*>(storage.data());
        info->Flags = FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
        info->FileNameLength = bytes;
        std::memcpy(info->FileName, dst.data(), bytes);
        done = SetFileInformationByHandle(from.h, FileRenameInfoEx, info,
            static_cast<DWORD>(storage.size())) != FALSE;
    }
    void OnOK() override { result.Resolve(Napi::Boolean::New(Env(), done)); }
    void OnError(const Napi::Error& error) override { result.Reject(error.Value()); }
};
Napi::Value Start(const Napi::CallbackInfo& args) {
    if (args.Length()!=2 || !args[0].IsString() || !args[1].IsString()) return args.Env().Undefined();
    auto* worker = new Publish(args);
    auto promise = worker->promise();
    worker->Queue();
    return promise;
}
Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("publish", Napi::Function::New(env, Start));
    return exports;
}
}
NODE_API_MODULE(shared_history, Init);
