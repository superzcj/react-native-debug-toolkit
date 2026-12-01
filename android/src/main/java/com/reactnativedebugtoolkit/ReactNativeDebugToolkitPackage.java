package com.reactnativedebugtoolkit;

import android.content.pm.ApplicationInfo;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;

import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.NativeModule;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.uimanager.ViewManager;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

public class ReactNativeDebugToolkitPackage implements ReactPackage {
  private static final String VIEW_INSPECTOR_MODULE_CLASS =
      "com.reactnativedebugtoolkit.DebugToolkitViewInspectorModule";

  @Nullable
  private static NativeModule createViewInspectorModule(@NonNull ReactApplicationContext reactContext) {
    try {
      Class<?> moduleClass = Class.forName(VIEW_INSPECTOR_MODULE_CLASS);
      Object instance = moduleClass
          .getConstructor(ReactApplicationContext.class)
          .newInstance(reactContext);
      return instance instanceof NativeModule ? (NativeModule) instance : null;
    } catch (ReflectiveOperationException ignored) {
      // Excluded from release builds via the debug-only Android source set.
      return null;
    }
  }

  @NonNull
  @Override
  public List<NativeModule> createNativeModules(@NonNull ReactApplicationContext reactContext) {
    List<NativeModule> modules = new ArrayList<>(Arrays.<NativeModule>asList(
        new DebugToolkitDevConnectModule(reactContext),
        new DebugToolkitNativeLogsModule(reactContext)));
    if ((reactContext.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
      NativeModule inspector = createViewInspectorModule(reactContext);
      if (inspector != null) {
        modules.add(inspector);
      }
    }
    return modules;
  }

  @NonNull
  @Override
  public List<ViewManager> createViewManagers(@NonNull ReactApplicationContext reactContext) {
    return java.util.Collections.emptyList();
  }
}
