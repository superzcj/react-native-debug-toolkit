#if DEBUG
#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#import <objc/message.h>

static NSBundle *DebugToolkitEmbeddedFLEXBundle(void)
{
  NSString *frameworksPath = [NSBundle mainBundle].privateFrameworksPath;
  if (frameworksPath.length == 0) { return nil; }
  NSString *bundlePath = [frameworksPath stringByAppendingPathComponent:@"FLEX.framework"];
  NSBundle *bundle = [NSBundle bundleWithPath:bundlePath];
  NSString *executablePath = bundle.executablePath;
  if (executablePath.length == 0 || ![[NSFileManager defaultManager] fileExistsAtPath:executablePath]) {
    return nil;
  }
  return bundle;
}

@interface DebugToolkitViewInspector : NSObject <RCTBridgeModule>
@end

@implementation DebugToolkitViewInspector

RCT_EXPORT_MODULE(DebugToolkitViewInspector)

+ (BOOL)requiresMainQueueSetup { return NO; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }

- (NSDictionary *)constantsToExport
{
  BOOL available = NSClassFromString(@"FLEXManager") != Nil || DebugToolkitEmbeddedFLEXBundle() != nil;
  return @{ @"isAvailable": @(available) };
}

RCT_EXPORT_METHOD(show:(RCTPromiseResolveBlock)resolve
                  rejecter:(__unused RCTPromiseRejectBlock)reject)
{
  Class managerClass = NSClassFromString(@"FLEXManager");
  if (!managerClass) {
    NSBundle *flexBundle = DebugToolkitEmbeddedFLEXBundle();
    if (flexBundle && (flexBundle.isLoaded || [flexBundle load])) {
      managerClass = NSClassFromString(@"FLEXManager");
    }
  }
  if (!managerClass) { resolve(@"unavailable"); return; }
  id manager = ((id (*)(id, SEL))objc_msgSend)(managerClass, NSSelectorFromString(@"sharedManager"));
  ((void (*)(id, SEL))objc_msgSend)(manager, NSSelectorFromString(@"showExplorer"));
  resolve(@"opened");
}

@end
#endif
