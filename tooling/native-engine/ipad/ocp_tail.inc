using Pnts = NCollection_Array1<gp_Pnt>; using HPnts = NCollection_HArray1<gp_Pnt>; using Shapes = NCollection_List<TopoDS_Shape>; using ShapeMap = NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher>;

static void by_hand_first(std::map<std::string, py::module_>& M) {
  py::class_<Standard_Transient, opencascade::handle<Standard_Transient>>(M["Standard"], "Standard_Transient");
  py::class_<Pnts>(M["collections"], "Array1_gp_Pnt").def(py::init<int, int>()).def("SetValue", [](Pnts& a, int i, const gp_Pnt& p) { a.SetValue(i, p); }).def("Value", [](const Pnts& a, int i) { return gp_Pnt(a.Value(i)); }).def("Size", [](const Pnts& a) { return (int)a.Size(); }).def("__len__", [](const Pnts& a) { return (int)a.Size(); });
  py::class_<HPnts, opencascade::handle<HPnts>, Standard_Transient>(M["collections"], "HArray1_gp_Pnt").def(py::init([](int a, int b) { return new HPnts(a, b); })).def("SetValue", [](HPnts& a, int i, const gp_Pnt& p) { a.SetValue(i, p); }).def("Value", [](const HPnts& a, int i) { return gp_Pnt(a.Value(i)); });
  py::class_<Message_ProgressRange>(M["Message"], "ProgressRangeBase"); py::class_<OwnRange, Message_ProgressRange>(M["Message"], "Message_ProgressRange", py::multiple_inheritance()).def(py::init<>());
  py::class_<Messenger>(M["Message"], "Message_Messenger").def("RemovePrinters", [](Messenger&, py::object) { return Message::DefaultMessenger()->RemovePrinters(STANDARD_TYPE(Message_Printer)); });
  struct Msg {}; py::class_<Msg>(M["Message"], "Message").def_static("DefaultMessenger_s", []() { return Messenger(); });
  struct Printer {}; py::class_<Printer>(M["Message"], "Message_Printer").def_static("get_type_descriptor_s", []() { return py::none(); });
  static PyObject* failure = PyErr_NewException("OCP.Standard.Standard_Failure", PyExc_Exception, nullptr); M["Standard"].add_object("Standard_Failure", py::reinterpret_borrow<py::object>(failure));
  py::register_exception_translator([](std::exception_ptr p) { try { if (p) std::rethrow_exception(p); } catch (const Standard_Failure& e) { PyErr_SetString(failure, e.what()); } });
}

template <class T> static T cast_to(const TopoDS_Shape& s, TopAbs_ShapeEnum k) { if (!s.IsNull() && s.ShapeType() != k) throw Standard_TypeMismatch("TopoDS: another kind of shape"); T t; static_cast<TopoDS_Shape&>(t) = s; return t; }

static void put(std::string& o, float f) { o.append(reinterpret_cast<const char*>(&f), 4); }
// All of a solid's triangles, face after face, as OpenCascade's own binary STL writer gives them (kernel_native.py _solid_triangles reads only the corners).
static bool write_stl(const TopoDS_Shape& s, const std::string& path) {
  std::string o; uint32_t n = 0;
  for (TopExp_Explorer x(s, TopAbs_FACE); x.More(); x.Next()) {
    TopLoc_Location l; opencascade::handle<Poly_Triangulation> T = BRep_Tool::Triangulation(TopoDS::Face(x.Current()), l); if (T.IsNull()) continue;
    const gp_Trsf tr = l.Transformation(); const bool rev = x.Current().Orientation() == TopAbs_REVERSED;
    for (int i = 1; i <= T->NbTriangles(); i++) {
      int a, b, c; T->Triangle(i).Get(a, b, c); if (rev) std::swap(b, c); for (int k = 0; k < 3; k++) put(o, 0);
      for (int k : {a, b, c}) { const gp_Pnt p = T->Node(k).Transformed(tr); put(o, (float)p.X()); put(o, (float)p.Y()); put(o, (float)p.Z()); }
      o.append(2, '\0'); n++;
    }
  }
  if (!n) return false;
  FILE* f = fopen(path.c_str(), "wb"); if (!f) return false; char head[80] = "STL"; bool ok = fwrite(head, 80, 1, f) == 1 && fwrite(&n, 4, 1, f) == 1 && fwrite(o.data(), o.size(), 1, f) == 1; return fclose(f) == 0 && ok;
}
struct StlOut { bool ASCIIMode = false; };

static void by_hand_last(std::map<std::string, py::module_>& M) {
  py::class_<Shapes>(M["collections"], "List_TopoDS_Shape").def(py::init<>()).def(py::init([](const Shapes& o) { return new Shapes(o); })).def("Append", [](Shapes& L, const TopoDS_Shape& s) { L.Append(s); }).def("Append", [](Shapes& L, Shapes& o) { L.Append(o); }).def("First", [](const Shapes& L) { return TopoDS_Shape(L.First()); }).def("Size", [](const Shapes& L) { return (int)L.Size(); })
    .def("IsEmpty", [](const Shapes& L) { return L.IsEmpty(); }).def("RemoveFirst", [](Shapes& L) { L.RemoveFirst(); }).def("Reverse", [](Shapes& L) { L.Reverse(); }).def("__len__", [](const Shapes& L) { return (int)L.Size(); })
    .def("__bool__", [](const Shapes&) { return true; })  // as OCP: an empty list is still a list
    .def("__iter__", [](const Shapes& L) { py::list o; for (const TopoDS_Shape& s : L) o.append(py::cast(TopoDS_Shape(s))); return py::iter(o); });
  py::class_<ShapeMap>(M["collections"], "IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher").def(py::init<>()).def("Add", [](ShapeMap& m, const TopoDS_Shape& s) { return (int)m.Add(s); }).def("FindIndex", [](const ShapeMap& m, const TopoDS_Shape& s) { return (int)m.FindIndex(s); }).def("Contains", [](const ShapeMap& m, const TopoDS_Shape& s) { return m.Contains(s); })
    .def("FindKey", [](const ShapeMap& m, int i) { return TopoDS_Shape(m.FindKey(i)); }).def("__call__", [](const ShapeMap& m, int i) { return TopoDS_Shape(m.FindKey(i)); }).def("Extent", [](const ShapeMap& m) { return (int)m.Extent(); }).def("Size", [](const ShapeMap& m) { return (int)m.Extent(); }).def("__len__", [](const ShapeMap& m) { return (int)m.Extent(); }).def("__bool__", [](const ShapeMap&) { return true; });
  struct Bin {}; py::class_<Bin>(M["BinTools"], "BinTools")
    .def_static("Read_s", [](TopoDS_Shape& s, py::object f, py::object) { std::istringstream i(std::string(py::bytes(f.attr("read")()))); BinTools::Read(s, i); })
    .def_static("Write_s", [](const TopoDS_Shape& s, py::object f, py::object) { std::ostringstream o; BinTools::Write(s, o); f.attr("write")(py::bytes(o.str())); })
    .def_static("Write_s", [](const TopoDS_Shape& s, py::object f, bool t, bool n, BinTools_FormatVersion v, py::object) { std::ostringstream o; BinTools::Write(s, o, t, n, v); f.attr("write")(py::bytes(o.str())); });
  auto give = [](py::object c, const char* n, py::cpp_function f) { c.attr(n) = f; };
  py::object shape = M["TopoDS"].attr("TopoDS_Shape");  // the engine finds a face by its hash, and asks "if shape:"
  give(shape, "__hash__", py::cpp_function([](const TopoDS_Shape& s) { return (py::ssize_t)std::hash<TopoDS_Shape>{}(s); }, py::is_method(shape)));
  give(shape, "__bool__", py::cpp_function([](const TopoDS_Shape& s) { return !s.IsNull(); }, py::is_method(shape)));
  py::object cmd = M["BRepBuilderAPI"].attr("BRepBuilderAPI_Command"); give(cmd, "__bool__", py::cpp_function([](const BRepBuilderAPI_Command& c) { return c.IsDone(); }, py::is_method(cmd)));
  py::module_ t = M["TopoDS"].def_submodule("TopoDS");
#define CAST(N, K) t.def(#N, [](const TopoDS_Shape& s) { return cast_to<TopoDS_##N>(s, K); })
  CAST(Vertex, TopAbs_VERTEX); CAST(Edge, TopAbs_EDGE); CAST(Wire, TopAbs_WIRE); CAST(Face, TopAbs_FACE); CAST(Shell, TopAbs_SHELL); CAST(Solid, TopAbs_SOLID); CAST(Compound, TopAbs_COMPOUND);
  py::class_<StlOut>(M["StlAPI"], "StlAPI_Writer").def(py::init<>()).def_readwrite("ASCIIMode", &StlOut::ASCIIMode).def("Write", [](StlOut&, const TopoDS_Shape& s, const std::string& path, py::object) { return write_stl(s, path); });
}

PYBIND11_MODULE(OCP, m) {
  m.doc() = "OpenCascade for the native engine inside the 2DCAD iPad app"; m.attr("__path__") = py::list();
  std::map<std::string, py::module_> M; py::dict mods = py::module_::import("sys").attr("modules");
  for (const char* n : MODS) { M[n] = m.def_submodule(n); mods[(std::string("OCP.") + n).c_str()] = M[n]; }
  enums(M); by_hand_first(M); classes(M); by_hand_last(M);
  m.def("set_signals", []() { OSD::SetSignal(OSD_SignalMode_Set, false); }, "a crash inside OpenCascade is a failed step (server.py catch_crashes)");
  m.def("memory_mb", []() { task_vm_info_data_t t; mach_msg_type_number_t n = TASK_VM_INFO_COUNT; return task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&t, &n) == KERN_SUCCESS ? t.phys_footprint / 1048576.0 : 0.0; }, "what the whole app uses, as iPadOS counts it");
  m.def("stop", [](bool on) { ocp_mini_stop(on); });
}
