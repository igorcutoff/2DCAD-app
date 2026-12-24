// Made by native-engine/ipad/gen_ocp.py: do not edit. The part of OCP that native-engine/engine/ uses.
#include <atomic>
#include <cstdio>
#include <map>
#include <sstream>
#include <string>
#include <vector>
#include <pybind11/pybind11.h>
#include <pybind11/stl.h>
#include <Standard_Handle.hxx>
#include <Standard_Failure.hxx>
#include <Standard_Transient.hxx>
#include <NCollection_Array1.hxx>
#include <NCollection_HArray1.hxx>
#include <NCollection_List.hxx>
#include <NCollection_IndexedMap.hxx>
#include <TopTools_ShapeMapHasher.hxx>
#include <Message_ProgressIndicator.hxx>
#include <Message_ProgressScope.hxx>
#include <Message_Messenger.hxx>
#include <OSD.hxx>
#include <Standard_ErrorHandler.hxx>
#include <mach/mach.h>
//INCLUDES//
namespace py = pybind11;
PYBIND11_DECLARE_HOLDER_TYPE(T, opencascade::handle<T>, true)

// Cancel inside the app, where the engine is no process that can be ended: every progress range the engine hands to a step of OpenCascade asks this
// flag. Each range has an indicator of its own, which goes after it (OpenCascade's own Start() on a shared one would pull the ground from under the last).
static std::atomic<bool> STOP{false};
class StopFlag : public Message_ProgressIndicator { public: bool UserBreak() override { return STOP; } void Show(const Message_ProgressScope&, const bool) override {} };
struct RangeOwner { opencascade::handle<StopFlag> ind = new StopFlag(); };
struct OwnRange : RangeOwner, Message_ProgressRange { OwnRange() : Message_ProgressRange(ind->Start()) {} };
extern "C" void ocp_mini_stop(int on) { STOP = on != 0; }
// A crash inside OpenCascade comes back to the call that led to it as Standard_Failure, once set_signals is on: inside the app nothing else would be left to catch it.
#define CATCH OCC_CATCH_SIGNALS
struct Messenger {};
// Bases that only their own children may delete; none is ever held as itself.
namespace std { template <> struct default_delete<BRepAlgoAPI_Algo> { void operator()(BRepAlgoAPI_Algo*) const {} }; template <> struct default_delete<BOPAlgo_Algo> { void operator()(BOPAlgo_Algo*) const {} }; }
