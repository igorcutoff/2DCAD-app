# Connecting an AI agent to 2DCAD

An AI agent can work in the 2DCAD you have open: read the model, draw sketches, add and edit features, build
assemblies, export STEP/STL and set up CAM. You see every change as it happens, and Ctrl+Z undoes it.

It works with any agent that can use MCP servers (Claude Code, Claude Desktop, Cursor, Codex, Gemini CLI, LM Studio
and others), and with any program that can send HTTP requests.

## 1. Open 2DCAD and turn Agent Access on

Open the installed **2DCAD** (Mac or Windows), then **Tools > Agent Access... > Turn On**. The status bar shows
"● Agent Access on". It stays on until you turn it off or quit 2DCAD.

You can also run 2DCAD from its source folder (`python3 app/serve.py`, then http://localhost:5177); it works the same
way there, for that browser tab.

## 2. Add the MCP server to the agent

The Agent Access window shows these lines with the real path filled in. The MCP server comes with the app:

- Mac: `/Applications/2DCAD.app/Contents/Resources/agent/2dcad_mcp.py`
- Windows: `%LOCALAPPDATA%\Programs\2DCADCAM\agent\2dcad_mcp.py`

Claude Code (on Windows, `python` instead of `python3`):

```bash
claude mcp add 2dcad -- python3 "/Applications/2DCAD.app/Contents/Resources/agent/2dcad_mcp.py"
```

Claude Desktop, Cursor and most other MCP apps (their MCP settings file):

```json
{ "mcpServers": { "2dcad": { "command": "python3", "args": ["/Applications/2DCAD.app/Contents/Resources/agent/2dcad_mcp.py"] } } }
```

The MCP server needs Python 3.8 or later and nothing else. It finds the 2DCAD that is open by itself: the app writes
its port to `agent-endpoint.json` beside the key file, and the MCP server also tries 51779 (the installed apps) and
5177 (serve.py). Options:
- `--port N`: use only this port.
- `--token-file PATH`: where the agent's key is. By default this is the file 2DCAD writes: `~/2DCADCAM/agent-token` on a Mac, `%LOCALAPPDATA%\2DCADCAM\agent-token` on Windows.
- `--export-dir FOLDER`: a folder you choose for exports. With it, `export` writes the STEP or STL file there; without it, the file goes back to the agent inside the answer.

## 2DCAD on an iPad

On a Mac paired with the iPad in Xcode (by cable or Wi-Fi), with Agent Access turned on in 2DCAD on the iPad:

    claude mcp add 2dcad-ipad -- python3 /Applications/2DCAD.app/Contents/Resources/agent/2dcad_mcp.py --ipad

`--ipad NAME` picks one when several devices are connected. The Mac finds the iPad and reads its key through Xcode
(`xcrun devicectl`); each call is signed with that key, which is never sent. Keep 2DCAD in front on the iPad.
To start 2DCAD on the iPad with Agent Access on (and a file open) from the Mac, with nobody at the iPad:
`python3 mac-build/ipad-agent-start.py [FILE]` (the iPad must be unlocked).

## The tools

The list, with each tool's inputs, is `tools.json`:

- **Reading:** list_documents, get_model, get_sketch, get_geometry (faces and edges with refs to pass back), list_feature_types, screenshot, set_view.
- **Parts:** new_part, switch_document, add_sketch, edit_sketch, set_dimension, add_feature, edit_feature, delete_feature, suppress_feature, set_parameter, undo, redo, rebuild.
- **Assemblies:** new_assembly, insert_component (from parts already open), add_mate, edit_mate, delete_mate, delete_component, move_component, set_component, interference.
- **Export and CAM:** export (STEP/STL as data), cam_status, cam_add_operation, cam_delete_operation, cam_set_tool, cam_gcode (text only), save_document (asks you first).

## Without MCP: plain HTTP

```bash
TOKEN=$(cat ~/2DCADCAM/agent-token)
curl -s -X POST http://localhost:51779/agent/call \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"tool": "get_model", "args": {}}'
```

The answer is `{"ok": true, "result": {...}}` or `{"ok": false, "error": "..."}`. `POST /agent/tools` returns the tool
list, and `POST /agent/status` returns whether 2DCAD is connected.

## What the agent cannot do

- **Files:** it never names, opens, reads or writes a file. It works on documents you have open. Exports come back to it as data (or go into `--export-dir` if you set one). Save shows you an Allow / Don't Allow window first.
- **Machines:** G-code only comes back as text. 2DCAD never saves it for the agent or sends it to a machine.
- **Reach:** it can only connect from this computer. A web page cannot call it (requests with an Origin header are refused), and nothing gets through without the key in the agent-token file, which only your user account can read.
- **Your work in progress:** while you have a sketch, a tool or a command panel open, the agent's changes are refused until you finish. Its reads still work.

Any program running as your user on this computer can read the key file and so use the agent API. That is the same
reach such a program already has over your files.
