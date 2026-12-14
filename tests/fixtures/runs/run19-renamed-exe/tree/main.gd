extends Node3D

# =========================================================
#  Cat Jump 3D —— 3D 涂鸦跳跃 / 猫咪跳猫抓板
#  纯程序化建模：猫咪、猫抓板、云 全部用 Mesh 拼出来
# =========================================================

# ---------------- 手感参数 ----------------
const GRAVITY := 28.0
const JUMP_V := 14.4          # 普通弹跳初速度（跳高约 3.70）
const SPRING_V := 20.5        # 弹簧猫抓板（跳高约 7.5）
const MOVE_SPEED := 12.0
const HALF_W := 8.5           # 横向活动半径（穿墙）
const PLAT_R := 1.4           # 猫抓板半径
const CAM_SIZE := 15.0        # 正交相机视口高度
const DEATH_BELOW := 8.0
const SPAWN_AHEAD := 26.0
const RECYCLE_BELOW := 18.0
const BASE_SCALE := 1.55      # 猫整体缩放
const PTS_PER_UNIT := 10
const SAVE_PATH := "user://catjump3d.cfg"

# ---------------- 运行时状态 ----------------
var cam: Camera3D
var plat_root: Node3D
var deco_root: Node3D
var cat: Node3D
var cat_model: Node3D
var cat_tail: Array = []

var platforms: Array = []     # [{node, kind, base_x, phase, amp, dead}]
var clouds: Array = []        # [{node, vx}]
var marks: Array = []         # 背景涂鸦爪印 [{node, vx}]

var cat_pos := Vector3.ZERO
var vel_y := 0.0
var vel_x := 0.0
var cam_y := 3.5
var peak_y := 0.0
var next_spawn_y := 0.0
var last_plat_x := 0.0
var score := 0
var best := 0
var state := "menu"           # menu / play / over
var t := 0.0
var squash := 0.0
var shake := 0.0
var auto_play := false

var rng := RandomNumberGenerator.new()

# ---------------- UI ----------------
var ui_font: SystemFont
var score_label: Label
var best_label: Label
var menu_root: Control
var over_root: Control
var over_score: Label
var over_best: Label

# ---------------- 材质 ----------------
var mat_paper_a: StandardMaterial3D
var mat_paper_b: StandardMaterial3D
var mat_paper_c: StandardMaterial3D
var mat_core: StandardMaterial3D
var mat_rope: StandardMaterial3D
var mat_spring: StandardMaterial3D
var mat_crack: StandardMaterial3D
var mat_cloud: StandardMaterial3D
var mat_shine: StandardMaterial3D
var mat_mark: StandardMaterial3D
var env_res: Environment
var ui_layer: CanvasLayer


# =========================================================
#  启动
# =========================================================
func _ready() -> void:
	rng.randomize()
	_load_best()
	_make_materials()
	_build_sky()
	_build_layers()
	_build_camera()
	_build_cat()
	_build_ui()
	_new_game(true)
	print("[CATJUMP] ready  godot=", Engine.get_version_info().string, "  state=", state)

	var args := OS.get_cmdline_args()
	if "--selftest" in args:
		auto_play = true
		_selftest_loop()
	elif "--shot" in args:
		_shot_loop()
	elif "--probecat" in args:
		_probe_cat()


func _probe_cat() -> void:
	if plat_root != null:
		plat_root.visible = false
	if deco_root != null:
		deco_root.visible = false
	if ui_layer != null:
		ui_layer.visible = false
	if env_res != null:
		env_res.background_mode = Environment.BG_COLOR
		env_res.background_color = Color(0.0, 0.0, 0.0)
		env_res.ambient_light_source = Environment.AMBIENT_SOURCE_DISABLED
		env_res.ambient_light_energy = 0.0
	var f := 0
	while f < 24:
		await get_tree().process_frame
		f += 1
	await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	img.save_png("C:/tmp/catjump_catonly.png")
	var x0 := 99999
	var y0 := 99999
	var x1 := -1
	var y1 := -1
	var cnt := 0
	var step := 2
	for y in range(0, img.get_height(), step):
		for x in range(0, img.get_width(), step):
			var c := img.get_pixel(x, y)
			if c.r + c.g + c.b > 0.12:
				cnt += 1
				if x < x0:
					x0 = x
				if y < y0:
					y0 = y
				if x > x1:
					x1 = x
				if y > y1:
					y1 = y
	print("[PROBECAT] bbox x=", x0, "..", x1, " y=", y0, "..", y1,
		" w=", x1 - x0 + 1, " h=", y1 - y0 + 1, " sampled_px=", cnt * step * step,
		" pct_w=", snappedf(100.0 * (x1 - x0 + 1) / img.get_width(), 0.1),
		" pct_h=", snappedf(100.0 * (y1 - y0 + 1) / img.get_height(), 0.1),
		" cat_pos=", cat_pos)
	get_tree().quit()


func _selftest_loop() -> void:
	_start()
	var kinds := {}
	var jumped := 0
	var deaths := 0
	var last_state := state
	while t < 60.0:
		await get_tree().process_frame
		for p in platforms:
			kinds[p["kind"]] = true
		if state != last_state:
			last_state = state
			if state == "over":
				deaths += 1
				_restart()
	print("[SELFTEST] t=", snappedf(t, 0.1), " state=", state, " peak=", snappedf(peak_y, 0.01),
		" score=", score, " plats_live=", platforms.size(), " next_spawn=", snappedf(next_spawn_y, 0.1),
		" kinds=", kinds.keys(), " deaths=", deaths, " cat_x=", snappedf(cat_pos.x, 0.01))
	get_tree().quit()


func _shot_loop() -> void:
	_start()
	auto_play = true
	var frames := 0
	while frames < 150:
		await get_tree().process_frame
		frames += 1
	await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	var out := "C:/tmp/catjump_shot.png"
	var err: int = img.save_png(out)
	print("[SHOT] ", out, " err=", err, " size=", img.get_size(), " state=", state,
		" cat_y=", snappedf(cat_pos.y, 0.01), " score=", score)

	# --- 证明渲染出的像素确实对得上 3D 物体位置 ---
	var cat_head: Vector2 = cam.unproject_position(cat_pos + Vector3(0.0, 1.05, 0.0))
	var cat_body: Vector2 = cam.unproject_position(cat_pos + Vector3(0.0, 0.50, 0.0))
	print("[PROBE] cat_head_screen=", cat_head, " px=", _px(img, cat_head),
		" | cat_body_screen=", cat_body, " px=", _px(img, cat_body))

	for i in mini(3, platforms.size()):
		var p: Dictionary = platforms[i]
		var n: Node3D = p["node"]
		if not is_instance_valid(n):
			continue
		var sp: Vector2 = cam.unproject_position(n.position + Vector3(0.0, 0.0, 0.0))
		var spt: Vector2 = cam.unproject_position(n.position + Vector3(0.0, -0.28, 0.0))
		print("[PROBE] plat", i, " kind=", p["kind"], " world=", n.position,
			" screen=", sp, " px_top=", _px(img, spt))
	get_tree().quit()


func _px(img: Image, s: Vector2) -> String:
	var x := int(round(s.x))
	var y := int(round(s.y))
	if x < 0 or y < 0 or x >= img.get_width() or y >= img.get_height():
		return "OUT_OF_BOUNDS"
	var c := img.get_pixel(x, y)
	return "(%.3f,%.3f,%.3f)" % [c.r, c.g, c.b]


func _make_materials() -> void:
	mat_paper_a = _mat(Color(0.700, 0.462, 0.243), 0.95)
	mat_paper_b = _mat(Color(0.560, 0.345, 0.165), 0.95)
	mat_paper_c = _mat(Color(0.831, 0.639, 0.408), 0.9)
	mat_core = _mat(Color(0.396, 0.259, 0.145), 1.0)
	mat_rope = _mat(Color(0.878, 0.804, 0.663), 1.0)
	mat_crack = _mat(Color(0.859, 0.827, 0.776), 1.0)
	mat_spring = _mat(Color(0.725, 0.760, 0.804), 0.35, 0.65)
	var cl := _mat(Color(1.0, 1.0, 1.0), 1.0)
	cl.emission_enabled = true
	cl.emission = Color(0.62, 0.72, 0.82)
	cl.emission_energy_multiplier = 0.28
	mat_cloud = cl
	var sh := _mat(Color(1.0, 1.0, 1.0), 0.25)
	sh.emission_enabled = true
	sh.emission = Color(1.0, 1.0, 1.0)
	sh.emission_energy_multiplier = 0.35
	mat_shine = sh

	var mk := StandardMaterial3D.new()
	mk.albedo_color = Color(0.588, 0.729, 0.878, 0.55)
	mk.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	mk.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mk.cull_mode = BaseMaterial3D.CULL_DISABLED
	mat_mark = mk


func _mat(c: Color, rough: float, metal: float = 0.0) -> StandardMaterial3D:
	var m := StandardMaterial3D.new()
	m.albedo_color = c
	m.roughness = rough
	m.metallic = metal
	return m


# =========================================================
#  环境
# =========================================================
func _build_sky() -> void:
	var env := Environment.new()
	env.background_mode = Environment.BG_SKY
	var sky := Sky.new()
	var sm := ProceduralSkyMaterial.new()
	sm.sky_top_color = Color(0.475, 0.714, 0.941)
	sm.sky_horizon_color = Color(0.886, 0.945, 0.996)
	sm.ground_horizon_color = Color(0.886, 0.945, 0.996)
	sm.ground_bottom_color = Color(0.784, 0.863, 0.918)
	sm.sun_angle_max = 24.0
	sm.sun_curve = 0.12
	sky.sky_material = sm
	env.sky = sky
	env.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	env.ambient_light_energy = 0.85
	env.tonemap_mode = Environment.TONE_MAPPER_FILMIC
	env.tonemap_white = 6.0
	env_res = env
	var we := WorldEnvironment.new()
	we.environment = env
	add_child(we)

	var sun := DirectionalLight3D.new()
	sun.light_color = Color(1.0, 0.972, 0.902)
	sun.light_energy = 1.25
	sun.rotation_degrees = Vector3(-44.0, -34.0, 0.0)
	add_child(sun)

	var fill := DirectionalLight3D.new()
	fill.light_color = Color(0.706, 0.827, 1.0)
	fill.light_energy = 0.28
	fill.rotation_degrees = Vector3(-14.0, 152.0, 0.0)
	add_child(fill)


func _build_layers() -> void:
	plat_root = Node3D.new()
	plat_root.name = "Platforms"
	add_child(plat_root)
	deco_root = Node3D.new()
	deco_root.name = "Clouds"
	add_child(deco_root)


func _build_camera() -> void:
	cam = Camera3D.new()
	cam.projection = Camera3D.PROJECTION_ORTHOGONAL
	cam.size = CAM_SIZE
	cam.near = 0.05
	cam.far = 200.0
	cam.position = Vector3(4.2, 6.3, 26.0)
	add_child(cam)
	cam.look_at(Vector3(0.0, 3.5, 0.0))
	cam.current = true


# =========================================================
#  猫咪（3D 程序化建模）
# =========================================================
func _build_cat() -> void:
	cat = Node3D.new()
	cat.name = "Cat"
	add_child(cat)

	cat_model = Node3D.new()
	cat_model.name = "Model"
	cat_model.scale = Vector3.ONE * BASE_SCALE
	cat.add_child(cat_model)

	var fur := _mat(Color(0.920, 0.520, 0.160), 0.92)
	var fur_dark := _mat(Color(0.660, 0.310, 0.070), 0.92)
	var cream := _mat(Color(1.0, 0.953, 0.882), 0.94)
	var pink := _mat(Color(0.961, 0.667, 0.663), 0.9)
	var black := _mat(Color(0.09, 0.075, 0.08), 0.35)

	# --- 身体 ---
	cat_model.add_child(_sph(0.40, 0.80, fur, Vector3(0.0, 0.50, 0.0), Vector3(1.0, 0.98, 0.88)))
	# 白肚毛
	cat_model.add_child(_sph(0.205, 0.41, cream, Vector3(0.0, 0.46, 0.248), Vector3(0.90, 0.98, 0.45)))
	# 橘色虎斑纹
	cat_model.add_child(_sph(0.406, 0.055, fur_dark, Vector3(0.0, 0.36, 0.0), Vector3(1.0, 1.0, 0.885)))
	cat_model.add_child(_sph(0.398, 0.05, fur_dark, Vector3(0.0, 0.60, 0.0), Vector3(1.0, 1.0, 0.885)))

	# --- 头 ---
	cat_model.add_child(_sph(0.34, 0.68, fur, Vector3(0.0, 1.02, 0.03)))
	# 脸颊绒毛
	cat_model.add_child(_sph(0.115, 0.23, cream, Vector3(-0.207, 0.925, 0.20), Vector3(1.0, 0.9, 0.85)))
	cat_model.add_child(_sph(0.115, 0.23, cream, Vector3(0.207, 0.925, 0.20), Vector3(1.0, 0.9, 0.85)))

	# --- 耳朵 ---
	var ear_mesh := CylinderMesh.new()
	ear_mesh.top_radius = 0.0
	ear_mesh.bottom_radius = 0.145
	ear_mesh.height = 0.27
	ear_mesh.radial_segments = 4
	ear_mesh.rings = 1
	for s in [-1.0, 1.0]:
		var ear := MeshInstance3D.new()
		ear.mesh = ear_mesh
		ear.material_override = fur
		ear.position = Vector3(0.185 * s, 1.30, 0.02)
		ear.rotation_degrees = Vector3(0.0, 45.0, -13.0 * s)
		cat_model.add_child(ear)

		var inner := MeshInstance3D.new()
		inner.mesh = ear_mesh
		inner.material_override = pink
		inner.scale = Vector3(0.6, 0.68, 0.6)
		inner.position = Vector3(0.185 * s, 1.285, 0.075)
		inner.rotation_degrees = Vector3(0.0, 45.0, -13.0 * s)
		cat_model.add_child(inner)

	# --- 眼睛 ---
	for s in [-1.0, 1.0]:
		cat_model.add_child(_sph(0.066, 0.132, black, Vector3(0.138 * s, 1.055, 0.297), Vector3(1.0, 1.12, 0.85)))
		cat_model.add_child(_sph(0.023, 0.046, mat_shine, Vector3(0.152 * s, 1.078, 0.335)))
		cat_model.add_child(_sph(0.013, 0.026, mat_shine, Vector3(0.115 * s, 1.022, 0.338)))

	# --- 鼻子 / 嘴 ---
	cat_model.add_child(_sph(0.042, 0.075, pink, Vector3(0.0, 0.945, 0.333), Vector3(1.15, 0.85, 0.8)))
	var mouth := MeshInstance3D.new()
	var mb := BoxMesh.new()
	mb.size = Vector3(0.075, 0.014, 0.014)
	mouth.mesh = mb
	mouth.material_override = black
	mouth.position = Vector3(0.0, 0.905, 0.345)
	cat_model.add_child(mouth)

	# --- 胡须 ---
	for s in [-1.0, 1.0]:
		for k in 2:
			var wk := MeshInstance3D.new()
			var wb := BoxMesh.new()
			wb.size = Vector3(0.27, 0.013, 0.013)
			wk.mesh = wb
			wk.material_override = mat_shine
			wk.position = Vector3(0.33 * s, 0.965 - k * 0.052, 0.235)
			var tilt := 0.10 if k == 0 else -0.06
			var spin := -22.0 * float(s)
			wk.rotation_degrees = Vector3(0.0, spin, tilt * 57.3 * s)
			cat_model.add_child(wk)

	# --- 四爪 ---
	var paws := [
		Vector3(-0.195, 0.095, 0.19),
		Vector3(0.195, 0.095, 0.19),
		Vector3(-0.215, 0.09, -0.13),
		Vector3(0.215, 0.09, -0.13)
	]
	for p in paws:
		cat_model.add_child(_sph(0.115, 0.23, cream, p, Vector3(1.0, 0.82, 1.06)))

	# --- 尾巴（分段，运行时摆动） ---
	cat_tail.clear()
	for i in 5:
		var r: float = 0.076 - i * 0.007
		var h: float = r * 2.0
		var m: StandardMaterial3D = fur
		if i >= 4:
			m = cream
		var seg := _sph(r, h, m, Vector3(0.30 + i * 0.055, 0.30 + i * 0.135, -0.185))
		cat_model.add_child(seg)
		cat_tail.append(seg)


func _sph(r: float, h: float, mm: Material, pos: Vector3, scl: Vector3 = Vector3.ONE) -> MeshInstance3D:
	var mi := MeshInstance3D.new()
	var sm := SphereMesh.new()
	sm.radius = r
	sm.height = h
	sm.radial_segments = 24
	sm.rings = 12
	mi.mesh = sm
	mi.material_override = mm
	mi.position = pos
	mi.scale = scl
	return mi


# =========================================================
#  猫抓板平台
# =========================================================
func _make_platform(pos: Vector3, kind: String) -> void:
	var node := Node3D.new()
	node.name = "Plat_" + kind
	node.position = pos
	plat_root.add_child(node)

	# 瓦楞纸卷：5 层交替颜色
	for i in 5:
		var mi := MeshInstance3D.new()
		var cm := CylinderMesh.new()
		cm.top_radius = PLAT_R
		cm.bottom_radius = PLAT_R * 1.02
		cm.height = 0.11
		cm.radial_segments = 36
		cm.rings = 1
		mi.mesh = cm
		mi.position.y = -0.495 + i * 0.11
		if kind == "fragile":
			mi.material_override = mat_crack if i % 2 == 0 else mat_paper_b
		else:
			mi.material_override = mat_paper_a if i % 2 == 0 else mat_paper_b
		node.add_child(mi)

	# 顶面
	var cap := MeshInstance3D.new()
	var cm2 := CylinderMesh.new()
	cm2.top_radius = PLAT_R * 0.995
	cm2.bottom_radius = PLAT_R * 0.995
	cm2.height = 0.05
	cm2.radial_segments = 36
	cap.mesh = cm2
	cap.position.y = -0.02
	cap.material_override = mat_paper_c if kind != "fragile" else mat_crack
	node.add_child(cap)

	# 纸卷轴心
	var hole := MeshInstance3D.new()
	var hm := CylinderMesh.new()
	hm.top_radius = 0.30
	hm.bottom_radius = 0.30
	hm.height = 0.075
	hm.radial_segments = 24
	hole.mesh = hm
	hole.position.y = 0.028
	hole.material_override = mat_core
	node.add_child(hole)

	# 外圈麻绳
	var rope := MeshInstance3D.new()
	var tm := TorusMesh.new()
	tm.inner_radius = PLAT_R * 0.82
	tm.outer_radius = PLAT_R * 1.0
	tm.rings = 26
	tm.ring_segments = 8
	rope.mesh = tm
	rope.position.y = 0.012
	rope.material_override = mat_rope
	node.add_child(rope)

	# 类型装饰
	if kind == "spring":
		for k in 4:
			var coil := MeshInstance3D.new()
			var t2 := TorusMesh.new()
			t2.inner_radius = 0.115
			t2.outer_radius = 0.185
			t2.rings = 16
			t2.ring_segments = 6
			coil.mesh = t2
			coil.position.y = 0.09 + k * 0.072
			coil.material_override = mat_spring
			node.add_child(coil)
		var plate := MeshInstance3D.new()
		var cm3 := CylinderMesh.new()
		cm3.top_radius = 0.22
		cm3.bottom_radius = 0.22
		cm3.height = 0.07
		cm3.radial_segments = 20
		plate.mesh = cm3
		plate.position.y = 0.415
		plate.material_override = mat_spring
		node.add_child(plate)

	if kind == "fragile":
		for k in 3:
			var cr := MeshInstance3D.new()
			var cb := BoxMesh.new()
			cb.size = Vector3(PLAT_R * 1.06, 0.018, 0.028)
			cr.mesh = cb
			cr.material_override = mat_core
			cr.position = Vector3(0.0, 0.008, 0.0)
			cr.rotation_degrees = Vector3(0.0, -34.0 + k * 34.0, 0.0)
			node.add_child(cr)

	platforms.append({
		"node": node,
		"kind": kind,
		"base_x": pos.x,
		"phase": rng.randf() * TAU,
		"amp": 1.45,
		"dead": false
	})


func _spawn_next() -> void:
	var gap := rng.randf_range(2.5, 3.0)
	if next_spawn_y < 6.0:
		gap = 2.7
	var h: float = next_spawn_y + gap
	next_spawn_y = h

	var lo: float = -HALF_W + PLAT_R + 0.3
	var hi: float = HALF_W - PLAT_R - 0.3
	var x := rng.randf_range(lo, hi)
	var tries := 0
	while absf(x - last_plat_x) < 1.3 and tries < 8:
		x = rng.randf_range(lo, hi)
		tries += 1
	last_plat_x = x

	var kind := "normal"
	var r := rng.randf()
	if h > 10.0:
		if r < 0.13:
			kind = "spring"
		elif r < 0.33:
			kind = "fragile"
		elif r < 0.52:
			kind = "moving"
	elif h > 4.0:
		if r < 0.14:
			kind = "spring"
		elif r < 0.23:
			kind = "fragile"
	else:
		if r < 0.18:
			kind = "spring"

	_make_platform(Vector3(x, h, 0.0), kind)


func _make_clouds() -> void:
	for i in 15:
		var g := Node3D.new()
		g.position = Vector3(
			rng.randf_range(-HALF_W - 6.0, HALF_W + 6.0),
			-8.0 + i * 4.2 + rng.randf_range(-1.5, 1.5),
			-14.0
		)
		var s := rng.randf_range(0.85, 1.7)
		for k in 4:
			var mi := MeshInstance3D.new()
			var sm := SphereMesh.new()
			var rr := rng.randf_range(0.68, 1.05) * s
			sm.radius = rr
			sm.height = rr * 1.55
			sm.radial_segments = 16
			sm.rings = 8
			mi.mesh = sm
			mi.material_override = mat_cloud
			mi.position = Vector3(
				(k - 1.5) * 0.92 * s + rng.randf_range(-0.2, 0.2),
				rng.randf_range(-0.22, 0.26) * s,
				0.0
			)
			g.add_child(mi)
		deco_root.add_child(g)
		clouds.append({"node": g, "vx": rng.randf_range(0.22, 0.68)})


func _make_marks() -> void:
	# 背景涂鸦爪印（贴纸感，unshaded 半透明白）
	for i in 16:
		var g := Node3D.new()
		g.position = Vector3(
			rng.randf_range(-HALF_W - 2.5, HALF_W + 2.5),
			-6.0 + i * 3.3 + rng.randf_range(-1.1, 1.1),
			-9.0
		)
		var s := rng.randf_range(0.72, 1.30)
		g.rotation.z = rng.randf_range(-0.7, 0.7)
		g.add_child(_sph(0.30 * s, 0.10 * s, mat_mark, Vector3.ZERO, Vector3(1.0, 1.12, 1.0)))
		for k in 4:
			var ang: float = -0.95 + k * 0.63
			var rr: float = 0.44 * s
			g.add_child(_sph(
				0.135 * s, 0.055 * s, mat_mark,
				Vector3(sin(ang) * rr, cos(ang) * rr * 1.05 + 0.17 * s, 0.0)
			))
		deco_root.add_child(g)
		marks.append({"node": g, "vx": rng.randf_range(-0.12, 0.12)})


# =========================================================
#  UI
# =========================================================
func _build_ui() -> void:
	ui_font = SystemFont.new()
	ui_font.font_names = PackedStringArray([
		"Microsoft YaHei UI", "Microsoft YaHei", "SimHei",
		"Noto Sans CJK SC", "PingFang SC", "sans-serif"
	])
	ui_font.subpixel_positioning = TextServer.SUBPIXEL_POSITIONING_AUTO

	var layer := CanvasLayer.new()
	ui_layer = layer
	add_child(layer)
	var root := Control.new()
	root.set_anchors_preset(Control.PRESET_FULL_RECT)
	root.mouse_filter = Control.MOUSE_FILTER_IGNORE
	layer.add_child(root)

	score_label = _lab("0", 46, Color(0.16, 0.20, 0.27))
	score_label.position = Vector2(34, 20)
	root.add_child(score_label)

	best_label = _lab("BEST 0", 22, Color(0.36, 0.44, 0.53))
	best_label.position = Vector2(37, 82)
	root.add_child(best_label)

	# ---- 菜单 ----
	var mc := CenterContainer.new()
	mc.set_anchors_preset(Control.PRESET_FULL_RECT)
	mc.mouse_filter = Control.MOUSE_FILTER_IGNORE
	root.add_child(mc)
	menu_root = mc

	var mv := VBoxContainer.new()
	mv.alignment = BoxContainer.ALIGNMENT_CENTER
	mv.add_theme_constant_override("separation", 10)
	mv.size_flags_horizontal = Control.SIZE_SHRINK_CENTER
	mc.add_child(mv)

	mv.add_child(_row_lab("CAT JUMP 3D", 58, Color(0.13, 0.17, 0.24)))
	mv.add_child(_row_lab("3D 涂鸦跳跃 · 猫咪跳猫抓板", 24, Color(0.30, 0.38, 0.47)))
	var sp1 := Control.new()
	sp1.custom_minimum_size = Vector2(0, 14)
	mv.add_child(sp1)
	mv.add_child(_row_lab("← → 或 A D 左右移动", 21, Color(0.40, 0.48, 0.57)))
	mv.add_child(_row_lab("自动弹跳 · 弹簧板跳更高 · 碎板只准踩一次", 19, Color(0.46, 0.54, 0.63)))
	var sp2 := Control.new()
	sp2.custom_minimum_size = Vector2(0, 22)
	mv.add_child(sp2)
	var b1 := _btn("开 始 跳 跃")
	b1.pressed.connect(_start)
	mv.add_child(b1)

	# ---- 结束 ----
	var oc := CenterContainer.new()
	oc.set_anchors_preset(Control.PRESET_FULL_RECT)
	oc.mouse_filter = Control.MOUSE_FILTER_IGNORE
	oc.visible = false
	root.add_child(oc)
	over_root = oc

	var ov := VBoxContainer.new()
	ov.alignment = BoxContainer.ALIGNMENT_CENTER
	ov.add_theme_constant_override("separation", 12)
	ov.size_flags_horizontal = Control.SIZE_SHRINK_CENTER
	oc.add_child(ov)

	ov.add_child(_row_lab("掉 下 去 啦", 52, Color(0.13, 0.17, 0.24)))
	over_score = _row_lab("本次得分 0", 28, Color(0.30, 0.38, 0.47))
	ov.add_child(over_score)
	over_best = _row_lab("最高 0", 20, Color(0.46, 0.54, 0.63))
	ov.add_child(over_best)
	var sp3 := Control.new()
	sp3.custom_minimum_size = Vector2(0, 18)
	ov.add_child(sp3)
	var b2 := _btn("再 来 一 次")
	b2.pressed.connect(_restart)
	ov.add_child(b2)

	set_hud_visible(false)


func _lab(txt: String, size: int, col: Color) -> Label:
	var l := Label.new()
	l.text = txt
	l.add_theme_font_override("font", ui_font)
	l.add_theme_font_size_override("font_size", size)
	l.add_theme_color_override("font_color", col)
	l.add_theme_color_override("font_outline_color", Color(1.0, 1.0, 1.0, 0.95))
	l.add_theme_constant_override("outline_size", 9)
	l.mouse_filter = Control.MOUSE_FILTER_IGNORE
	return l


func _row_lab(txt: String, size: int, col: Color) -> Label:
	var l := _lab(txt, size, col)
	l.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	l.size_flags_horizontal = Control.SIZE_SHRINK_CENTER
	return l


func _btn(txt: String) -> Button:
	var b := Button.new()
	b.text = txt
	b.focus_mode = Control.FOCUS_NONE
	b.size_flags_horizontal = Control.SIZE_SHRINK_CENTER

	var sb := StyleBoxFlat.new()
	sb.bg_color = Color(1.0, 0.976, 0.949, 0.97)
	sb.set_corner_radius_all(26)
	sb.content_margin_left = 44
	sb.content_margin_right = 44
	sb.content_margin_top = 14
	sb.content_margin_bottom = 16
	sb.border_width_bottom = 5
	sb.border_color = Color(0.929, 0.561, 0.235)
	sb.shadow_size = 10
	sb.shadow_color = Color(0.42, 0.31, 0.18, 0.16)
	sb.shadow_offset = Vector2(0, 4)
	b.add_theme_stylebox_override("normal", sb)

	var sbh := sb.duplicate() as StyleBoxFlat
	sbh.bg_color = Color(1.0, 0.878, 0.706)
	sbh.shadow_size = 4
	b.add_theme_stylebox_override("hover", sbh)
	b.add_theme_stylebox_override("pressed", sbh)
	b.add_theme_stylebox_override("focus", sbh)

	b.add_theme_font_override("font", ui_font)
	b.add_theme_font_size_override("font_size", 25)
	b.add_theme_color_override("font_color", Color(0.25, 0.19, 0.13))
	b.add_theme_color_override("font_hover_color", Color(0.16, 0.12, 0.08))
	return b


func set_hud_visible(v: bool) -> void:
	score_label.visible = v
	best_label.visible = v


# =========================================================
#  一局游戏
# =========================================================
func _new_game(show_menu: bool) -> void:
	for i in range(platforms.size() - 1, -1, -1):
		var p: Dictionary = platforms[i]
		var n: Node3D = p["node"]
		if is_instance_valid(n):
			n.queue_free()
	platforms.clear()

	for i in range(clouds.size() - 1, -1, -1):
		var c: Dictionary = clouds[i]
		var cn: Node3D = c["node"]
		if is_instance_valid(cn):
			cn.queue_free()
	clouds.clear()
	_make_clouds()

	for i in range(marks.size() - 1, -1, -1):
		var mk: Dictionary = marks[i]
		var mn: Node3D = mk["node"]
		if is_instance_valid(mn):
			mn.queue_free()
	marks.clear()
	_make_marks()

	cat_pos = Vector3(0.0, 0.0, 0.0)
	vel_x = 0.0
	vel_y = 0.0
	peak_y = 0.0
	next_spawn_y = 0.0
	last_plat_x = 0.0
	score = 0
	squash = 0.0
	shake = 0.0

	_make_platform(Vector3(0.0, 0.0, 0.0), "normal")
	while next_spawn_y < SPAWN_AHEAD:
		_spawn_next()

	cat.position = cat_pos
	cat.rotation = Vector3.ZERO
	cat_model.scale = Vector3.ONE * BASE_SCALE
	score_label.text = "0"
	best_label.text = "BEST " + str(best)

	over_root.visible = false
	if show_menu:
		state = "menu"
		menu_root.visible = true
		cam_y = 5.0
		set_hud_visible(false)
	else:
		state = "play"
		menu_root.visible = false
		cam_y = cat_pos.y + 1.5
		set_hud_visible(true)
	_refresh_camera()


func _start() -> void:
	if state == "play":
		return
	state = "play"
	menu_root.visible = false
	over_root.visible = false
	set_hud_visible(true)
	cam_y = cat_pos.y + 1.5
	vel_y = JUMP_V
	squash = 0.6
	_refresh_camera()


func _restart() -> void:
	_new_game(false)
	vel_y = JUMP_V
	squash = 0.6


func _game_over() -> void:
	if state == "over":
		return
	state = "over"
	if score > best:
		best = score
		_save_best()
	over_score.text = "本次得分 " + str(score)
	over_best.text = "最高 " + str(best)
	best_label.text = "BEST " + str(best)
	over_root.visible = true
	print("[CATJUMP] game_over score=", score, " best=", best, " peak=", snappedf(peak_y, 0.01))


# =========================================================
#  主循环
# =========================================================
func _process(delta: float) -> void:
	t += delta
	_move_clouds(delta)
	if state == "play":
		_sim(delta)
	_anim_cat(delta)
	_update_camera(delta)
	if shake > 0.0:
		shake = maxf(0.0, shake - delta * 3.0)


func _sim(delta: float) -> void:
	# --- 输入 ---
	var ax := 0.0
	if auto_play:
		ax = _auto_ax()
	elif Input.is_key_pressed(KEY_A) or Input.is_key_pressed(KEY_LEFT) or Input.is_action_pressed("ui_left"):
		ax -= 1.0
	if not auto_play and (Input.is_key_pressed(KEY_D) or Input.is_key_pressed(KEY_RIGHT) or Input.is_action_pressed("ui_right")):
		ax += 1.0
	if ax == 0.0 and not auto_play and Input.is_mouse_button_pressed(MOUSE_BUTTON_LEFT):
		var mp := get_viewport().get_mouse_position()
		var vs := get_viewport().get_visible_rect().size
		if mp.x < vs.x * 0.5 - 40.0:
			ax -= 1.0
		elif mp.x > vs.x * 0.5 + 40.0:
			ax += 1.0
	vel_x = move_toward(vel_x, ax * MOVE_SPEED, 80.0 * delta)

	# --- 水平（穿墙） ---
	cat_pos.x += vel_x * delta
	if cat_pos.x > HALF_W:
		cat_pos.x = -HALF_W
	elif cat_pos.x < -HALF_W:
		cat_pos.x = HALF_W

	# --- 垂直 ---
	var prev_y: float = cat_pos.y
	vel_y -= GRAVITY * delta
	cat_pos.y += vel_y * delta

	# --- 落地判定（只在下落时） ---
	if vel_y < 0.0:
		for i in range(platforms.size() - 1, -1, -1):
			var p: Dictionary = platforms[i]
			if p["dead"]:
				continue
			var n: Node3D = p["node"]
			if not is_instance_valid(n):
				continue
			var py: float = n.position.y
			if prev_y >= py - 0.06 and cat_pos.y <= py:
				if absf(cat_pos.x - n.position.x) <= PLAT_R + 0.30:
					_land(p, py)
					break

	# --- 平台动态 ---
	for p in platforms:
		if p["kind"] == "moving":
			var mn: Node3D = p["node"]
			if is_instance_valid(mn):
				mn.position.x = p["base_x"] + sin(t * 1.5 + p["phase"]) * p["amp"]

	# --- 回收 ---
	var limit: float = cam_y - RECYCLE_BELOW
	for i in range(platforms.size() - 1, -1, -1):
		var p: Dictionary = platforms[i]
		var n: Node3D = p["node"]
		if not is_instance_valid(n):
			platforms.remove_at(i)
			continue
		if n.position.y < limit:
			n.queue_free()
			platforms.remove_at(i)

	# --- 续生成 ---
	while next_spawn_y < cam_y + SPAWN_AHEAD:
		_spawn_next()

	# --- 计分 ---
	peak_y = maxf(peak_y, cat_pos.y)
	var s: int = int(maxf(0.0, peak_y) * PTS_PER_UNIT)
	if s != score:
		score = s
		score_label.text = str(score)

	# --- 死亡 ---
	if cat_pos.y < cam_y - DEATH_BELOW:
		_game_over()


func _auto_ax() -> float:
	var target_x: float = cat_pos.x
	var best_dy := 999.0
	for p in platforms:
		var n: Node3D = p["node"]
		if not is_instance_valid(n):
			continue
		var dy: float = n.position.y - cat_pos.y
		if dy > 0.6 and dy < best_dy:
			best_dy = dy
			target_x = n.position.x
	var d: float = target_x - cat_pos.x
	if absf(d) < 0.3:
		return 0.0
	return signf(d)


func _land(p: Dictionary, py: float) -> void:
	cat_pos.y = py
	var kind: String = p["kind"]
	vel_y = SPRING_V if kind == "spring" else JUMP_V
	squash = 1.0
	if kind == "spring":
		_pop(p)
		shake = 0.5
	elif kind == "fragile":
		_break_platform(p)


func _pop(p: Dictionary) -> void:
	var n: Node3D = p["node"]
	if not is_instance_valid(n):
		return
	var tw := create_tween()
	tw.tween_property(n, "scale", Vector3(1.07, 1.32, 1.07), 0.07)
	tw.tween_property(n, "scale", Vector3.ONE, 0.20)


func _break_platform(p: Dictionary) -> void:
	p["dead"] = true
	var n: Node3D = p["node"]
	if not is_instance_valid(n):
		return
	var tw := create_tween()
	tw.tween_property(n, "scale", Vector3(1.22, 0.12, 1.22), 0.26)
	tw.parallel().tween_property(n, "position:y", n.position.y - 1.1, 0.42)
	tw.tween_callback(n.queue_free)


func _anim_cat(delta: float) -> void:
	cat.position = cat_pos
	var k: float = clampf(delta * 9.0, 0.0, 1.0)
	var tilt: float = clampf(-vel_x * 0.026, -0.30, 0.30)
	cat.rotation.z = lerpf(cat.rotation.z, tilt, k)
	cat.rotation.y = lerpf(cat.rotation.y, clampf(vel_x * 0.014, -0.16, 0.16), k)

	var st := 0.0
	if state == "play":
		st = clampf(vel_y * 0.013, -0.18, 0.18)
	elif state == "menu":
		st = sin(t * 2.6) * 0.045

	squash = maxf(0.0, squash - delta * 4.2)
	var sq: float = 1.0 - squash * 0.24
	var wide: float = (1.0 - st * 0.55) * (1.0 + squash * 0.16)
	cat_model.scale = Vector3(
		BASE_SCALE * wide,
		BASE_SCALE * (1.0 + st) * sq,
		BASE_SCALE * wide
	)

	for i in range(cat_tail.size()):
		var seg: Node3D = cat_tail[i]
		seg.position.x = 0.30 + i * 0.055 + sin(t * 6.4 - i * 0.85) * 0.05 * (i + 1) * 0.5
		seg.position.y = 0.30 + i * 0.135 + cos(t * 5.1 - i * 0.7) * 0.022


func _move_clouds(delta: float) -> void:
	for c in clouds:
		var n: Node3D = c["node"]
		if not is_instance_valid(n):
			continue
		n.position.x += c["vx"] * delta
		if n.position.x > HALF_W + 13.0:
			n.position.x = -HALF_W - 13.0
		elif n.position.x < -HALF_W - 13.0:
			n.position.x = HALF_W + 13.0
		if n.position.y < cam_y - 24.0:
			n.position.y += 62.0
			n.position.x = rng.randf_range(-HALF_W - 8.0, HALF_W + 8.0)

	for m in marks:
		var mn: Node3D = m["node"]
		if not is_instance_valid(mn):
			continue
		mn.position.x += m["vx"] * delta
		if mn.position.x > HALF_W + 4.0:
			mn.position.x = -HALF_W - 4.0
		elif mn.position.x < -HALF_W - 4.0:
			mn.position.x = HALF_W + 4.0
		if mn.position.y < cam_y - 18.0:
			mn.position.y += 54.0
			mn.position.x = rng.randf_range(-HALF_W - 2.5, HALF_W + 2.5)
			mn.rotation.z = rng.randf_range(-0.7, 0.7)


func _update_camera(delta: float) -> void:
	if state == "play":
		cam_y = maxf(cam_y, cat_pos.y + 1.5)
	_refresh_camera()


func _refresh_camera() -> void:
	var oy: float = cam_y + 1.2
	var sx: float = 0.0
	var sy: float = 0.0
	if shake > 0.0:
		sx = sin(t * 61.0) * shake * 0.09
		sy = cos(t * 47.0) * shake * 0.09
	cam.position = Vector3(4.2 + sx, oy + 2.8 + sy, 26.0)
	cam.look_at(Vector3(0.0, oy, 0.0))


func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		var k: int = (event as InputEventKey).keycode
		if k == KEY_SPACE or k == KEY_ENTER or k == KEY_KP_ENTER:
			if state == "menu":
				_start()
				get_viewport().set_input_as_handled()
			elif state == "over":
				_restart()
				get_viewport().set_input_as_handled()
		elif k == KEY_ESCAPE:
			get_tree().quit()


# =========================================================
#  存档
# =========================================================
func _load_best() -> void:
	var cf := ConfigFile.new()
	if cf.load(SAVE_PATH) == OK:
		best = int(cf.get_value("score", "best", 0))


func _save_best() -> void:
	var cf := ConfigFile.new()
	cf.set_value("score", "best", best)
	cf.save(SAVE_PATH)
