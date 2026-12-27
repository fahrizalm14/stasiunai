#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>

typedef void (*OpenChat)(const char *);
@interface StasiunNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) OpenChat openChat;
@end

@implementation StasiunNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
    didReceiveNotificationResponse:(UNNotificationResponse *)response
             withCompletionHandler:(void (^)(void))complete {
    id chat = response.notification.request.content.userInfo[@"conversationId"];
    if ([response.actionIdentifier isEqual:UNNotificationDefaultActionIdentifier] &&
        [chat isKindOfClass:NSString.class]) {
        self.openChat([chat UTF8String]);
    }
    complete();
}
@end

// The center holds a weak reference. Install before the app finishes launching.
static StasiunNotificationDelegate *listener;
void stasiun_install_notifications(OpenChat openChat) {
    @autoreleasepool {
        NSBundle *bundle = NSBundle.mainBundle;
        if (![bundle.bundlePath.pathExtension isEqual:@"app"] ||
            ![bundle.bundleIdentifier isEqual:@"app.stasiunai.desktop"]) return;
        @try {
            listener = [StasiunNotificationDelegate new];
            listener.openChat = openChat;
            UNUserNotificationCenter.currentNotificationCenter.delegate = listener;
        } @catch (NSException *exception) {
            listener = nil;
            NSLog(@"StasiunAI notifications unavailable: %@", exception.reason);
        }
    }
}

// Called on a blocking worker. macOS remembers the user's first authorization decision.
bool stasiun_notify(const char *text, const char *chat) {
    if (!listener) return false;
    @autoreleasepool {
        @try {
            UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
            UNMutableNotificationContent *content = [UNMutableNotificationContent new];
            content.title = @"StasiunAI";
            content.body = [NSString stringWithUTF8String:text];
            content.userInfo = @{@"conversationId": [NSString stringWithUTF8String:chat]};
            UNNotificationRequest *request = [UNNotificationRequest
                requestWithIdentifier:NSUUID.UUID.UUIDString content:content trigger:nil];
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block bool sent = false;
            [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                completionHandler:^(BOOL granted, NSError *error) {
                    if (!granted || error) {
                        dispatch_semaphore_signal(done);
                        return;
                    }
                    [center addNotificationRequest:request withCompletionHandler:^(NSError *failure) {
                        sent = failure == nil;
                        dispatch_semaphore_signal(done);
                    }];
                }];
            dispatch_semaphore_wait(done, DISPATCH_TIME_FOREVER);
            return sent;
        } @catch (NSException *exception) {
            NSLog(@"StasiunAI notification failed: %@", exception.reason);
            return false;
        }
    }
}
