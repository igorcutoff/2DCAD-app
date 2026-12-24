// The native engine inside the iPad app (performance plan I.5): Python with native-engine/engine/server.py on a thread of its own, OpenCascade as the
// small OCP of gen_ocp.py. Built by build_engine.py as Engine.framework; the app loads it when it is there (App.swift InsideEngine) and calls these four.
#include <Python.h>
#include <pthread.h>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <condition_variable>
#include <string>
#include <thread>
extern "C" PyObject* PyInit_OCP();
extern "C" void ocp_mini_stop(int);
#define API extern "C" __attribute__((visibility("default")))

namespace {
std::mutex M; std::condition_variable C;
std::string home, tmp, cache, bad, ask, ans; bool begun = false, ready = false, asked = false, answered = false; std::mutex One;
bool running = false; unsigned long tid = 0; PyObject* inside = nullptr;  // running and tid only while holding Python's lock

std::string why() {  // the Python error now set, as text
  PyObject *t, *v, *b; PyErr_Fetch(&t, &v, &b); PyErr_NormalizeException(&t, &v, &b); std::string s = t ? ((PyTypeObject*)t)->tp_name : "error";
  if (v) if (PyObject* o = PyObject_Str(v)) { if (const char* c = PyUnicode_AsUTF8(o)) s += std::string(": ") + c; Py_DECREF(o); }
  Py_XDECREF(t); Py_XDECREF(v); Py_XDECREF(b); PyErr_Clear(); return s;
}
std::string start() {
  setenv("TMPDIR", tmp.c_str(), 1); PyImport_AppendInittab("OCP", PyInit_OCP);
  PyPreConfig p; PyPreConfig_InitIsolatedConfig(&p); p.utf8_mode = 1; PyStatus s = Py_PreInitialize(&p); if (PyStatus_Exception(s)) return s.err_msg ? s.err_msg : "Python did not start";
  PyConfig c; PyConfig_InitIsolatedConfig(&c); c.install_signal_handlers = 0; c.write_bytecode = 1; c.site_import = 0; c.module_search_paths_set = 1; c.buffered_stdio = 0;
  auto str = [&](wchar_t** at, const std::string& v) { return PyConfig_SetBytesString(&c, at, v.c_str()); };
  s = str(&c.home, home); if (!PyStatus_Exception(s)) s = str(&c.program_name, home + "/../2DCAD"); if (!PyStatus_Exception(s)) s = str(&c.executable, home.substr(0, home.rfind('/')) + "/2DCAD");  // Python finds its compiled parts (Frameworks/) from here
  if (!PyStatus_Exception(s)) s = str(&c.pycache_prefix, cache);  // the app's own folder cannot be written: compiled once into Caches
  for (const char* d : {"/engine", "/lib/python3.13", "/lib/python3.13/lib-dynload", "/site-packages"}) if (!PyStatus_Exception(s)) { wchar_t* w = Py_DecodeLocale((home + d).c_str(), nullptr); s = PyWideStringList_Append(&c.module_search_paths, w); PyMem_RawFree(w); }
  if (!PyStatus_Exception(s)) s = Py_InitializeFromConfig(&c);
  PyConfig_Clear(&c); if (PyStatus_Exception(s)) return s.err_msg ? s.err_msg : "Python did not start";
  PyObject* m = PyImport_ImportModule("server"); if (!m) return why();
  PyObject* r = PyObject_CallMethod(m, "inside_start", nullptr); if (!r) return why(); Py_DECREF(r);
  inside = PyObject_GetAttrString(m, "inside"); if (!inside) return why(); tid = PyThread_get_thread_ident(); return "";
}
std::string fail(const std::string& s) { std::string o = "{\"ok\": false, \"error\": \""; for (char c : s) { if (c == '"' || c == '\\') o += '\\'; if ((unsigned char)c >= 32) o += c; else o += ' '; } return o + "\"}"; }

void* work(void*) {
  std::string e = start(); PyThreadState* ts = e.empty() || Py_IsInitialized() ? PyEval_SaveThread() : nullptr;
  { std::lock_guard<std::mutex> g(M); bad = e; ready = true; } C.notify_all();
  while (e.empty()) {
    std::string q; { std::unique_lock<std::mutex> g(M); C.wait(g, [] { return asked; }); asked = false; q.swap(ask); }
    PyEval_RestoreThread(ts); running = true; std::string a;
    if (PyObject* s = PyUnicode_DecodeUTF8(q.data(), (Py_ssize_t)q.size(), "replace")) {
      q.clear(); PyObject* r = PyObject_CallOneArg(inside, s); Py_DECREF(s); Py_ssize_t n = 0; const char* c = r ? PyUnicode_AsUTF8AndSize(r, &n) : nullptr; if (c) a.assign(c, (size_t)n); Py_XDECREF(r);
    }
    if (a.empty()) a = PyErr_Occurred() ? fail(why()) : fail("no answer");
    running = false; PyThreadState_SetAsyncExc(tid, nullptr); ocp_mini_stop(0); ts = PyEval_SaveThread();  // a Cancel that came too late is dropped
    { std::lock_guard<std::mutex> g(M); ans.swap(a); answered = true; } C.notify_all();
  }
  return nullptr;
}
}

/// Starts it once (later calls only ask): nullptr when it runs, else why not. `home` holds engine/, lib/ and site-packages/.
API const char* engine_start(const char* h, const char* t, const char* k) {
  std::unique_lock<std::mutex> g(M);
  if (!begun) { begun = true; home = h; tmp = t; cache = k; pthread_attr_t a; pthread_attr_init(&a); pthread_attr_setstacksize(&a, 64 << 20); pthread_attr_set_qos_class_np(&a, QOS_CLASS_USER_INITIATED, 0); pthread_t x; int r = pthread_create(&x, &a, work, nullptr); pthread_attr_destroy(&a); if (r) { bad = "no thread"; ready = true; } else pthread_detach(x); }
  C.wait(g, [] { return ready; }); return bad.empty() ? nullptr : bad.c_str();
}
/// One call: its JSON answer, to be given back to engine_free. Waits for a call already running.
API char* engine_call(const char* q, long n, long* size) {
  std::lock_guard<std::mutex> one(One); std::unique_lock<std::mutex> g(M); ask.assign(q, (size_t)n); asked = true; answered = false; C.notify_all(); C.wait(g, [] { return answered; });
  char* o = (char*)malloc(ans.size() + 1); if (!o) { *size = 0; return nullptr; } memcpy(o, ans.c_str(), ans.size() + 1); *size = (long)ans.size(); ans = std::string(); return o;
}
API void engine_free(char* p) { free(p); }
/// Cancel: OpenCascade's step is asked to stop, and the engine's own code is broken into as soon as it has the word again.
API void engine_stop() {
  ocp_mini_stop(1);
  PyGILState_STATE g = PyGILState_Ensure(); if (running) PyThreadState_SetAsyncExc(tid, PyExc_KeyboardInterrupt); else ocp_mini_stop(0); PyGILState_Release(g);
}
