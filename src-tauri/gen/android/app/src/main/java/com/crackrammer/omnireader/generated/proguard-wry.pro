# THIS FILE IS AUTO-GENERATED. DO NOT MODIFY!!

# Copyright 2020-2023 Tauri Programme within The Commons Conservancy
# SPDX-License-Identifier: Apache-2.0
# SPDX-License-Identifier: MIT

-keep class com.crackrammer.omnireader.* {
  native <methods>;
}

-keep class com.crackrammer.omnireader.WryActivity {
  public <init>(...);

  void setWebView(com.crackrammer.omnireader.RustWebView);
  java.lang.Class getAppClass(...);
  java.lang.String getVersion();
}

-keep class com.crackrammer.omnireader.Ipc {
  public <init>(...);

  @android.webkit.JavascriptInterface public <methods>;
}

-keep class com.crackrammer.omnireader.RustWebView {
  public <init>(...);

  void loadUrlMainThread(...);
  void loadHTMLMainThread(...);
  void evalScript(...);
}

-keep class com.crackrammer.omnireader.RustWebChromeClient,com.crackrammer.omnireader.RustWebViewClient {
  public <init>(...);
}
