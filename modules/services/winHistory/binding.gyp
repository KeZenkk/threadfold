{
  "targets": [{
    "target_name": "shared_history",
    "sources": ["shared_history.cc"],
    "include_dirs": ["../../../node_modules/node-addon-api"],
    "defines": ["NAPI_VERSION=8", "NAPI_DISABLE_CPP_EXCEPTIONS", "NOMINMAX"]
  }]
}
