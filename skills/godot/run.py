# -*- coding: utf-8 -*-
"""Godot 游戏工程技能：探测引擎 / 建工程 / 自检 / 导出 exe。

def main(params): return str
params:
  action      probe | build | check | export   (必填)
  project_dir 工程绝对路径（build/check/export 用）
  game_name   游戏名（默认 Clay Hero）
  template    platformer | simple（默认 platformer）
"""
import os
import re
import json
import shutil
import subprocess

OFFICIAL_URL = "https://godotengine.org/download/windows/"
GODOT_EXE_NAMES = (
    "Godot_v4.7-stable_win64.exe", "Godot_v4.6-stable_win64.exe",
    "Godot_v4.5-stable_win64.exe", "Godot_v4.4-stable_win64.exe",
    "Godot_v4.3-stable_win64.exe", "Godot.exe", "godot.exe",
)


def find_godot():
    """返回 (exe_path, version_line) 或 (None, None)。按可信度排序探测。"""
    candidates = []
    # 1) PATH
    for nm in GODOT_EXE_NAMES + ("godot",):
        p = shutil.which(nm)
        if p:
            candidates.append(p)
    # 2) 常见安装位置
    env_roots = []
    for k in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA", "USERPROFILE"):
        v = os.environ.get(k)
        if v:
            env_roots.append(v)
    roots = list(env_roots) + ["D:\\", "C:\\Godot", "D:\\Godot"]
    for root in roots:
        if not root or not os.path.isdir(root):
            continue
        for nm in GODOT_EXE_NAMES:
            p = os.path.join(root, nm)
            if os.path.isfile(p):
                candidates.append(p)
        # 扫描 godot* 目录一层
        try:
            for entry in os.listdir(root):
                if "godot" not in entry.lower():
                    continue
                d = os.path.join(root, entry)
                if not os.path.isdir(d):
                    continue
                for nm in GODOT_EXE_NAMES:
                    p = os.path.join(d, nm)
                    if os.path.isfile(p):
                        candidates.append(p)
        except Exception:
            pass
    seen = set()
    for p in candidates:
        key = os.path.normcase(os.path.abspath(p))
        if key in seen:
            continue
        seen.add(key)
        ver = ""
        try:
            r = subprocess.run([p, "--version"], capture_output=True, text=True,
                               timeout=15, encoding="utf-8", errors="replace")
            if r.returncode == 0 and r.stdout.strip():
                ver = r.stdout.strip().splitlines()[0]
        except Exception:
            pass
        return os.path.abspath(p), ver
    return None, None


def install_hint():
    return (
        "本机没有找到 Godot 主程序，无法做引擎自检或导出 exe。\n"
        "安装步骤：打开 %s → 下载 Godot Engine 4.x 的 Windows Standard 版（不用装，解压即用）→ "
        "把解压出的 Godot_v4.x-stable_win64.exe 放到 D:\\Godot\\ 或直接双击运行。\n"
        "装好后对我说「用 Godot 自检/导出」，我会自动找到它并跑完整流程。\n"
        "注意：在你装好之前，我只会写工程文件，绝不会偷偷换成网页版。" % OFFICIAL_URL
    )


# ---------- 工程模板 ----------
def project_godot(name):
    return """; Engine configuration file.
; %s —— 由豆芽 godot 技能生成。
config_version=5

[application]
config/name="%s"
config/version="0.1.0"
run/main_scene="res://scenes/main.tscn"
config/features=PackedStringArray("4.3", "GL Compatibility")

[display]
window/size/viewport_width=1152
window/size/viewport_height=648
window/stretch/mode="canvas_items"
window/stretch/aspect="expand"

[input]
move_left={
"deadzone": 0.2,
"events": [Object(InputEventKey,"resource_name":"","physical_keycode":65), Object(InputEventKey,"resource_name":"","physical_keycode":4194319)]
}
move_right={
"deadzone": 0.2,
"events": [Object(InputEventKey,"resource_name":"","physical_keycode":68), Object(InputEventKey,"resource_name":"","physical_keycode":4194321)]
}
jump={
"deadzone": 0.2,
"events": [Object(InputEventKey,"resource_name":"","physical_keycode":32), Object(InputEventKey,"resource_name":"","physical_keycode":87)]
}
restart={
"deadzone": 0.2,
"events": [Object(InputEventKey,"resource_name":"","physical_keycode":82)]
}
""" % (name, name)


def main_scene():
    return """[gd_scene load_steps=5 format=3 uid="uid://bmain"]

[ext_resource type="Script" path="res://scripts/main.gd" id="1_main"]
[ext_resource type="PackedScene" path="res://scenes/player.tscn" id="2_player"]
[ext_resource type="PackedScene" path="res://scenes/coin.tscn" id="3_coin"]

[sub_resource type="RectangleShape2D" id="RectangleShape2D_ground"]
size = Vector2(1152.0, 40.0)

[node name="Main" type="Node2D"]
script = ExtResource("1_main")

[node name="Player" parent="." instance=ExtResource("2_player")]
position = Vector2(80, 500)

[node name="Ground" type="StaticBody2D" parent="."]
position = Vector2(576, 600)

[node name="CollisionShape2D" type="CollisionShape2D" parent="Ground"]
shape = SubResource("RectangleShape2D_ground")

[node name="Coin" parent="." instance=ExtResource("3_coin")]
position = Vector2(400, 460)

[node name="Coin2" parent="." instance=ExtResource("3_coin")]
position = Vector2(700, 460)

[node name="Camera2D" type="Camera2D" parent="."]
enabled = true
"""


def player_scene():
    return """[gd_scene load_steps=3 format=3 uid="uid://bplayer"]

[ext_resource type="Script" path="res://scripts/player.gd" id="1_player"]

[sub_resource type="RectangleShape2D" id="RectangleShape2D_player"]
size = Vector2(32, 48)

[node name="Player" type="CharacterBody2D"]
script = ExtResource("1_player")

[node name="CollisionShape2D" type="CollisionShape2D" parent="."]
shape = SubResource("RectangleShape2D_player")

[node name="Sprite2D" type="ColorRect" parent="."]
offset_left = -16.0
offset_top = -24.0
offset_right = 16.0
offset_bottom = 24.0
color = Color(0.13, 0.59, 1, 1)
"""


def coin_scene():
    return """[gd_scene load_steps=3 format=3 uid="uid://bcoin"]

[ext_resource type="Script" path="res://scripts/coin.gd" id="1_coin"]

[sub_resource type="CircleShape2D" id="CircleShape2D_coin"]
radius = 12.0

[node name="Coin" type="Area2D"]
script = ExtResource("1_coin")

[node name="CollisionShape2D" type="CollisionShape2D" parent="."]
shape = SubResource("CircleShape2D_coin")

[node name="Sprite2D" type="ColorRect" parent="."]
offset_left = -12.0
offset_top = -12.0
offset_right = 12.0
offset_bottom = 12.0
color = Color(1, 0.78, 0.15, 1)
"""


def main_gd():
    return """extends Node2D
## 关卡主控：统计金币，通关提示，按 R 重开。

var score := 0
var total := 0
var finished := false

func _ready() -> void:
\tfor c in get_tree().get_nodes_in_group("coins"):
\t\ttotal += 1
\t\tif c.has_signal("collected"):
\t\t\tc.connect("collected", _on_coin)

func _unhandled_input(e: InputEvent) -> void:
\tif e.is_action_pressed("restart"):
\t\tget_tree().reload_current_scene()

func _on_coin() -> void:
\tscore += 1
\tif score >= total and total > 0 and not finished:
\t\tfinished = true
\t\tprint("通关！共收集 %d 枚金币" % score)
"""


def player_gd():
    return """extends CharacterBody2D
## 平台跳跃玩家：A/D 或方向键移动，空格/W/上 跳。

const SPEED := 260.0
const JUMP := -520.0

func _physics_process(delta: float) -> void:
\tif not is_on_floor():
\t\tvelocity.y += 1500.0 * delta
\telse:
\t\tif Input.is_action_just_pressed("jump"):
\t\t\tvelocity.y = JUMP

\tvar dir := Input.get_action_strength("move_right") - Input.get_action_strength("move_left")
\tvelocity.x = dir * SPEED
\tmove_and_slide()
"""


def coin_gd():
    return """extends Area2D
## 金币：玩家碰到即消失并计分。

signal collected

func _ready() -> void:
\tadd_to_group("coins")
\tbody_entered.connect(_on_body)

func _on_body(body: Node2D) -> void:
\tif body.is_in_group("player") or body is CharacterBody2D:
\t\tcollected.emit()
\t\tqueue_free()
"""


def export_presets():
    return """[preset.0]
name="Windows Desktop"
platform="Windows Desktop"
runnable=true
advanced_options=false
dedicated_server=false
custom_features=""
export_filter="all_resources"
include_filter=""
exclude_filter=""
export_path="build/windows/game.exe"

[preset.0.options]
binary_format/architecture="x86_64"
application/product_name="Godot Game"
application/file_description="2D platformer"
application/company_name=""
debug/export_console_wrapper=1
texture_format/s3tc_bptc=true
texture_format/etc2_astc=false
"""


def build_project(params):
    ws = os.environ.get("AGENT_WORKSPACE") or os.path.expanduser("~")
    pd = (params.get("project_dir") or "").strip()
    if not pd:
        pd = os.path.join(ws, "godot-game")
    if not os.path.isabs(pd):
        pd = os.path.join(ws, pd)
    name = (params.get("game_name") or "Clay Hero").strip() or "Clay Hero"
    if os.path.exists(pd) and os.listdir(pd):
        # 不覆盖已有工程，避免误删用户文件
        if not os.path.isfile(os.path.join(pd, "project.godot")):
            return "错误：目录 %s 已存在且非空，但不是 Godot 工程。请换一个空目录。" % pd
    files = {
        "project.godot": project_godot(name),
        "export_presets.cfg": export_presets(),
        "scenes/main.tscn": main_scene(),
        "scenes/player.tscn": player_scene(),
        "scenes/coin.tscn": coin_scene(),
        "scripts/main.gd": main_gd(),
        "scripts/player.gd": player_gd(),
        "scripts/coin.gd": coin_gd(),
    }
    for rel, content in files.items():
        dest = os.path.join(pd, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "w", encoding="utf-8") as f:
            f.write(content)
    listing = "\n".join("  - " + r for r in sorted(files))
    return ("已生成 Godot 工程「%s」于：%s\n文件清单：\n%s\n\n"
            "下一步：装好 Godot 4.x 后，用编辑器打开该目录即可运行；"
            "或对我说「用 Godot 自检/导出」让我跑引擎自检和导出 exe。\n%s"
            % (name, pd, listing, install_hint() if not find_godot()[0] else "已检测到本机 Godot，可直接自检/导出。"))


def check_project(params, exe, ver):
    ws = os.environ.get("AGENT_WORKSPACE") or os.path.expanduser("~")
    pd = (params.get("project_dir") or "").strip() or os.path.join(ws, "godot-game")
    if not os.path.isabs(pd):
        pd = os.path.join(ws, pd)
    if not os.path.isfile(os.path.join(pd, "project.godot")):
        return "错误：%s 下没有 project.godot，不是有效 Godot 工程。" % pd
    # ★ 自适应校验：唯一硬要求是 project.godot。其余按工程**实际内容**给出，
    #   绝不把某个模板的文件名（如 coin.gd）写死成必需 —— 否则 FPS/RPG 等非平台跳跃
    #   工程会被误判"缺文件"，模型陷入反复补文件的死循环（2026-12-08 实测事故）。
    lines = ["工程自检：%s" % pd]
    lines.append("  OK  project.godot（Godot 工程标识）")
    scenes = []
    scripts = []
    for root, _dirs, files in os.walk(pd):
        if os.sep + ".godot" in root:
            continue
        rel_root = os.path.relpath(root, pd).replace("\\", "/")
        for fn in files:
            if fn.endswith(".tscn") or fn.endswith(".scn"):
                scenes.append(os.path.join(rel_root, fn) if rel_root != "." else fn)
            elif fn.endswith(".gd") and not fn.endswith(".gd.uid"):
                scripts.append(os.path.join(rel_root, fn) if rel_root != "." else fn)
    lines.append("  场景文件：%d 个（%s）" % (len(scenes), ", ".join(sorted(scenes)[:6]) or "无"))
    lines.append("  GDScript：%d 个（%s）" % (len(scripts), ", ".join(sorted(scripts)[:6]) or "无"))
    if not scenes:
        lines.append("  提示：没有场景文件，工程可能无法运行。")
    if exe:
        lines.append("\n检测到引擎：%s（%s），正在跑 godot --headless 导入自检……" % (exe, ver or "版本未知"))
        try:
            r = subprocess.run([exe, "--headless", "--editor", "--quit", "--path", pd],
                               capture_output=True, text=True, timeout=90,
                               encoding="utf-8", errors="replace", cwd=pd)
            combined = (r.stdout or "") + (r.stderr or "")
            tail = "\n".join(combined.splitlines()[-15:])
            errs = [ln for ln in combined.splitlines()
                    if ("ERROR:" in ln or "Parse Error" in ln) and "export_presets" not in ln]
            lines.append("引擎退出码：%d" % r.returncode)
            if tail:
                lines.append("引擎输出（末 15 行）：\n" + tail)
            if errs:
                lines.append("结论：引擎自检未通过 —— 输出里有 %d 条 ERROR，退出码 0 也不算通过。" % len(errs))
            elif r.returncode != 0:
                lines.append("结论：引擎自检未通过 —— 退出码 %d。" % r.returncode)
            else:
                lines.append("结论：引擎自检通过（退出码 0，无 ERROR）。")
        except Exception as e:
            lines.append("引擎自检执行失败：%s" % e)
    else:
        lines.append("\n" + install_hint())
    return "\n".join(lines)


def export_project(params, exe, ver):
    if not exe:
        return "无法导出 exe —— " + install_hint()
    ws = os.environ.get("AGENT_WORKSPACE") or os.path.expanduser("~")
    pd = (params.get("project_dir") or "").strip() or os.path.join(ws, "godot-game")
    if not os.path.isabs(pd):
        pd = os.path.join(ws, pd)
    if not os.path.isfile(os.path.join(pd, "project.godot")):
        return "错误：%s 下没有 project.godot，不是有效 Godot 工程。" % pd
    outdir = os.path.join(pd, "build", "windows")
    os.makedirs(outdir, exist_ok=True)
    out = os.path.join(outdir, "game.exe")
    lines = ["用 %s（%s）导出 Windows exe……" % (exe, ver or "版本未知")]
    try:
        r = subprocess.run([exe, "--headless", "--path", pd, "--export-release", "Windows Desktop", out],
                           capture_output=True, text=True, timeout=150,
                           encoding="utf-8", errors="replace", cwd=pd)
        tail = "\n".join((r.stdout + r.stderr).splitlines()[-15:])
        lines.append("退出码：%d" % r.returncode)
        if tail:
            lines.append("输出（末 15 行）：\n" + tail)
        if os.path.isfile(out):
            lines.append("导出成功：%s（%d 字节）" % (out, os.path.getsize(out)))
        else:
            lines.append("未生成 exe。常见原因：未安装导出模板（Editor → 管理导出模板 → 下载安装）。")
    except Exception as e:
        lines.append("导出执行失败：%s" % e)
    return "\n".join(lines)


def main(params):
    action = (params.get("action") or "").strip().lower()
    if action not in ("probe", "build", "check", "export"):
        return ("错误：action 必须是 probe/build/check/export 之一。"
                "probe=探测引擎，build=建工程，check=自检，export=导出 exe。")
    exe, ver = find_godot()
    if action == "probe":
        if exe:
            return "找到 Godot：%s\n版本：%s\n可直接用 check 自检、export 导出 exe。" % (exe, ver or "版本读取失败")
        return install_hint()
    if action == "build":
        return build_project(params)
    if action == "check":
        return check_project(params, exe, ver)
    return export_project(params, exe, ver)
