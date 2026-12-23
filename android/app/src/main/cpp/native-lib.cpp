// Starts Node.js (nodejs-mobile) inside the app and sends its output to logcat and a log file.
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "node.h"

static int pipeOut[2];
static FILE *logFile = nullptr;

static void *pumpOutput(void *) {
    char buf[2048];
    ssize_t n;
    while ((n = read(pipeOut[0], buf, sizeof(buf) - 1)) > 0) {
        buf[n] = 0;
        __android_log_write(ANDROID_LOG_INFO, "BabyMonitorNode", buf);
        if (logFile) { fwrite(buf, 1, (size_t) n, logFile); fflush(logFile); }
    }
    return nullptr;
}

static void redirectOutput(const char *logPath) {
    logFile = fopen(logPath, "w");
    setvbuf(stdout, nullptr, _IOLBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    pipe(pipeOut);
    dup2(pipeOut[1], STDOUT_FILENO);
    dup2(pipeOut[1], STDERR_FILENO);
    pthread_t t;
    pthread_create(&t, nullptr, pumpOutput, nullptr);
    pthread_detach(t);
}

extern "C" JNIEXPORT jint JNICALL
Java_org_babymonitor_app_NodeService_startNode(JNIEnv *env, jclass, jobjectArray args, jstring logPath) {
    const char *lp = env->GetStringUTFChars(logPath, nullptr);
    redirectOutput(lp);
    env->ReleaseStringUTFChars(logPath, lp);

    // Node expects all arguments in one contiguous block of memory.
    jsize argc = env->GetArrayLength(args);
    std::vector<std::string> parts;
    size_t total = 0;
    for (jsize i = 0; i < argc; i++) {
        auto s = (jstring) env->GetObjectArrayElement(args, i);
        const char *c = env->GetStringUTFChars(s, nullptr);
        parts.emplace_back(c);
        total += strlen(c) + 1;
        env->ReleaseStringUTFChars(s, c);
        env->DeleteLocalRef(s);
    }
    char *block = (char *) calloc(total, 1);
    std::vector<char *> argv;
    char *p = block;
    for (auto &s : parts) {
        memcpy(p, s.c_str(), s.size() + 1);
        argv.push_back(p);
        p += s.size() + 1;
    }
    return (jint) node::Start((int) argc, argv.data());
}
