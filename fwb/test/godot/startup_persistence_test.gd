extends SceneTree
## Contract tests use controlled acknowledgement signals, not a browser/SDK success claim.
const SaveService = preload("res://addons/fwb/services/save_service.gd")
const Screen = preload("res://addons/fwb/ui/save_start_screen.gd")
const Platform = preload("res://addons/fwb/platform.gd")
const FileAdapter = preload("res://addons/fwb/adapters/file_save_adapter.gd")

class Adapter extends RefCounted:
	var bytes := "save:old".to_utf8_buffer()
	var creates := 0
	var imports := 0
	var snapshot_reads := 0
	func get_local_snapshot() -> Dictionary:
		snapshot_reads += 1
		return {"exists": not bytes.is_empty(), "valid": true, "bytes": bytes, "summary": "Test save"}
	func validate_save(value: PackedByteArray) -> Dictionary:
		return {"ok": value.get_string_from_utf8().begins_with("save:")}
	func create_new_save() -> Dictionary:
		creates += 1
		bytes = "save:new".to_utf8_buffer()
		return {"ok": true, "path": "user://startup-test.cfg"}
	func import_save(value: PackedByteArray) -> Dictionary:
		imports += 1
		bytes = value.duplicate()
		return {"ok": true, "path": "user://startup-test.cfg"}

class Provider extends Node:
	signal lifecycle_changed(event: String)
	signal storage_barrier_changed(result: Dictionary)
	var barrier: Dictionary = {}
	var initial_state := "verifying"
	var fail_begin := false
	var begins := 0
	var retries: Array = []
	var reports: Array = []
	var rows: Array = []
	var bytes := PackedByteArray()
	var reads := 0
	var writes := 0
	func initialize() -> Dictionary:
		return {"cloud_save": true}
	func capabilities() -> Dictionary:
		return {"cloud_save": true}
	func list_cloud_archives() -> Dictionary:
		return {"status": "success", "archives": rows.duplicate(true)}
	func read_cloud_bytes(_uuid: String, _file: String) -> Dictionary:
		reads += 1
		return {"status": "success", "data": bytes.duplicate()}
	func report_file_written(path: String) -> void:
		reports.append(path)
	func write_cloud_bytes(_bytes: PackedByteArray, _metadata: Dictionary, _uuid: String) -> Dictionary:
		writes += 1
		return {"status": "success", "archive_uuid": "uploaded-a", "file_id": "uploaded-file"}
	func storage_barrier_status() -> Dictionary:
		return barrier.duplicate(true)
	func begin_storage_barrier(paths: Array) -> Dictionary:
		begins += 1
		if fail_begin:
			return {"ok": false, "state": "unavailable"}
		barrier = {"ok": true, "id": "test/%d" % begins, "state": initial_state, "files": paths.duplicate()}
		storage_barrier_changed.emit(barrier.duplicate(true))
		return barrier.duplicate(true)
	func retry_storage_barrier(id: String) -> Dictionary:
		retries.append(id)
		barrier.state = "verifying"
		storage_barrier_changed.emit(barrier.duplicate(true))
		return barrier.duplicate(true)
	func settle(state: String, id: String = "") -> void:
		var result := barrier.duplicate(true)
		result["state"] = state
		if not id.is_empty():
			result["id"] = id
		else:
			barrier = result.duplicate(true)
		storage_barrier_changed.emit(result)

var checks := 0
var failures: Array = []
var cases: Array = []
var screen_completions: Array = []

func _initialize() -> void:
	_run.call_deferred()

func check(value: bool, label: String) -> void:
	checks += 1
	if not value:
		failures.append(label)
		push_error(label)

func make_service(provider: Node, adapter: RefCounted) -> Node:
	var service := SaveService.new()
	service.setup(provider, adapter, {"gameId": "startup.barrier.test", "autoUpload": true})
	root.add_child(service)
	return service

func set_cloud(service: Node, provider: Provider) -> void:
	provider.rows = [{"archive_uuid": "cloud-a", "file_id": "file-a", "name": service._archive_name(),
		"extra": JSON.stringify({"fwb": 1, "game_id": "startup.barrier.test", "slot": "main"})}]
	provider.bytes = service._encode_envelope("save:cloud".to_utf8_buffer(), {}).data

func _run() -> void:
	root.content_scale_mode = Window.CONTENT_SCALE_MODE_DISABLED
	root.content_scale_size = Vector2i.ZERO
	await test_new()
	await test_cloud()
	await test_failures_and_dispose()
	await test_native()
	await test_upload_waits_for_gameplay()
	await test_synchronous_screen()
	for viewport_size in [Vector2i(320, 568), Vector2i(390, 844), Vector2i(540, 960)]:
		await test_screen(viewport_size, false)
		await test_screen(viewport_size, true)
	var report := {"checks": checks, "failures": failures, "cases": cases,
		"scope": "Native/headless service and real startup Control; browser acknowledgement is controlled. No real IndexedDB or platform SDK acceptance."}
	for argument in OS.get_cmdline_user_args():
		if argument.begins_with("--report="):
			var file := FileAccess.open(argument.trim_prefix("--report="), FileAccess.WRITE)
			file.store_string(JSON.stringify(report, "\t"))
	print("FWB_STARTUP_PERSISTENCE checks=%d failures=%d" % [checks, failures.size()])
	quit(0 if failures.is_empty() else 1)

func test_new() -> void:
	var provider := Provider.new()
	root.add_child(provider)
	var adapter := Adapter.new()
	var service := make_service(provider, adapter)
	await service.initialize()
	check(service.choose_new().status == "confirmation_required", "existing local bytes require overwrite consent")
	var result: Dictionary = service.choose_new(true, true)
	check(not result.ok and result.status == "persistence_pending", "new save returns pending, never selected before receipt")
	check(adapter.creates == 1 and adapter.imports == 0 and provider.begins == 1, "new save writes exactly once")
	check(service.snapshot().selection.is_empty() and service.snapshot().busy, "no selection token while verifying")
	check(service.start_session({"token": "forged"}).status == "invalid_selection", "cannot start unconfirmed save")
	check(service.choose_new(true).status == "busy" and service.choose_local().status == "busy", "both local choices blocked while verifying")
	check((await service.choose_cloud("cloud-a")).status == "busy", "cloud choice blocked while verifying")
	check((await service.refresh()).status == "busy" and (await service.upload_local()).status == "busy", "refresh and upload cannot bypass pending write")
	provider.settle("confirmed", "wrong-generation")
	check(service.snapshot().selection.is_empty(), "wrong generation ignored")
	provider.settle("unknown")
	check(service.snapshot().persistence.state == "unknown" and service.snapshot().persistence.can_retry, "unknown keeps same retryable write")
	check(adapter.bytes == "save:new".to_utf8_buffer(), "unknown does not roll back accepted volatile bytes")
	service.stop()
	check(service.choose_new(true).status == "busy" and service.snapshot().busy, "stop cannot unlock pending new save")
	service.retry_pending_save()
	check(provider.retries == ["test/1"] and adapter.creates == 1, "retry acknowledges same generation without recreating")
	provider.settle("confirmed")
	var selected: Dictionary = service.snapshot().selection
	check(not selected.is_empty() and selected.source == "new" and not selected.auto_backup, "confirmed creates selection; stop revoked backup consent")
	check(provider.reports.size() == 1, "confirmation does not report another write")
	provider.settle("unknown")
	check(service.snapshot().persistence.state == "confirmed" and service.snapshot().selection == selected, "late duplicate cannot demote confirmed selection")
	check(service.start_session(selected).ok, "confirmed selection may start session")
	check(service.choose_new(true).status == "requires_restart", "running session cannot create another new save")
	service.dispose()
	service.free()
	provider.free()
	cases.append("new_pending_unknown_retry_confirmed")

func test_cloud() -> void:
	var provider := Provider.new()
	provider.initial_state = "unknown"
	root.add_child(provider)
	var adapter := Adapter.new()
	var service := make_service(provider, adapter)
	set_cloud(service, provider)
	await service.initialize()
	var result: Dictionary = await service.choose_cloud("cloud-a", true)
	check(result.status == "persistence_pending" and service.snapshot().persistence.state == "unknown", "synchronous unknown from begin is observed by return path")
	check(provider.reads == 1 and adapter.imports == 1 and adapter.bytes == "save:cloud".to_utf8_buffer(), "cloud payload validated and imported exactly once")
	provider.lifecycle_changed.emit("background")
	check(service.snapshot().busy and service.snapshot().persistence.state == "unknown", "background does not release cloud import lock")
	check((await service.choose_cloud("cloud-a")).status == "busy" and service.choose_new(true).status == "busy", "background cannot re-import or create")
	service.retry_pending_save()
	provider.settle("confirmed")
	var state: Dictionary = service.snapshot()
	check(state.selection.source == "cloud" and not state.selection.auto_backup, "background revoked old account consent but preserves imported selection")
	check(state.upload_target == "new", "background does not restore previous account update target")
	check(provider.reads == 1 and adapter.imports == 1 and provider.reports.size() == 1, "retry does not download, import, or report twice")
	service.dispose()
	service.free()
	provider.free()
	cases.append("cloud_sync_unknown_background_retry")

func test_failures_and_dispose() -> void:
	var provider := Provider.new()
	root.add_child(provider)
	var adapter := Adapter.new()
	var service := make_service(provider, adapter)
	provider.barrier = {"state": "unknown", "id": "another-write"}
	check(service.choose_new(true).status == "busy" and adapter.creates == 0, "another pending barrier prevents replacement before adapter write")
	provider.barrier.clear()
	provider.fail_begin = true
	service.choose_new(true)
	check(service.snapshot().persistence.state == "unknown" and not service.snapshot().persistence.can_retry, "unavailable barrier cannot claim persistence")
	service.retry_pending_save()
	check(adapter.creates == 1 and provider.begins == 1 and service.choose_local().status == "busy", "missing receipt never permits reapply or volatile local bypass")
	service.dispose()
	service.free()
	provider.fail_begin = false
	service = make_service(provider, adapter)
	service.choose_new(true)
	service.dispose()
	var disposed_state: Dictionary = service.snapshot()
	provider.settle("confirmed")
	check(service.snapshot() == disposed_state and service.snapshot().selection.is_empty(), "disposed service ignores late completion")
	check(not provider.storage_barrier_changed.is_connected(service._on_storage_barrier_changed), "dispose disconnects acknowledgement callback")
	service.free()
	provider.free()
	cases.append("unavailable_busy_disposed")

func test_synchronous_screen() -> void:
	var provider := Provider.new()
	provider.initial_state = "confirmed"
	root.add_child(provider)
	var adapter := Adapter.new()
	adapter.bytes = PackedByteArray()
	var service := make_service(provider, adapter)
	set_cloud(service, provider)
	var screen := Screen.new()
	screen.configure(service, {"layout": "cover", "sourceLayout": "rows"})
	var completions_before := screen_completions.size()
	screen.completed.connect(func(value: Dictionary): screen_completions.append(value))
	root.add_child(screen)
	for frame in 3:
		await process_frame
	var source_button := screen.find_child("StartNew", true, false)
	source_button.pressed.emit()
	check(source_button.is_inside_tree(), "save notifications preserve the input target throughout its pressed event")
	check(screen_completions.size() == completions_before + 1, "synchronous selected signal plus method return completes only once")
	check(adapter.creates == 1 and service.snapshot().persistence.state == "confirmed", "synchronous begin confirmation is handled without waiting for later signal")
	screen.queue_free()
	await process_frame
	service.dispose()
	service.free()
	provider.barrier.clear()
	provider.initial_state = "verifying"
	service = make_service(provider, adapter)
	set_cloud(service, provider)
	await service.initialize()
	var old_selection: Dictionary = service.choose_local().selection
	await service.choose_cloud("cloud-a", true)
	check(service.start_session(old_selection).status == "invalid_selection", "starting cloud replacement invalidates old local selection token")
	provider.settle("confirmed")
	check(service.snapshot().selection.auto_backup and service.snapshot().upload_target == "selected", "confirmed cloud retains explicit consent when no lifecycle revoked it")
	check(service.start_session(service.snapshot().selection).ok and service.snapshot().auto_backup_active, "confirmed cloud consent starts normal auto backup session")
	service.dispose()
	service.free()
	provider.free()
	cases.append("synchronous_screen_and_cloud_consent")

func test_native() -> void:
	var provider := Platform.new()
	root.add_child(provider)
	var adapter := FileAdapter.new()
	adapter.setup("user://startup-native.cfg", func(bytes: PackedByteArray): return {"ok": bytes.get_string_from_utf8() == "save:native"}, func(): return "save:native".to_utf8_buffer())
	var service := make_service(provider, adapter)
	var result: Dictionary = service.choose_new(true)
	check(result.ok and result.status == "selected", "real native FileAccess adapter confirms synchronously")
	check(FileAccess.get_file_as_string("user://startup-native.cfg") == "save:native", "native confirmed bytes match actual master file")
	check(provider.storage_barrier_status().state == "confirmed" and service.snapshot().persistence.state == "confirmed", "native acknowledgement explicitly reflected in startup state")
	service.dispose()
	service.free()
	provider.free()
	cases.append("real_native_file_adapter")

func test_upload_waits_for_gameplay() -> void:
	var provider := Provider.new()
	root.add_child(provider)
	var adapter := Adapter.new()
	var service := make_service(provider, adapter)
	var selection: Dictionary = service.choose_local(true).selection
	service.start_session(selection)
	service.notify_local_saved()
	service._next_upload = 0.0
	provider.barrier = {"id": "gameplay/1", "state": "unknown"}
	adapter.bytes = "save:unconfirmed-gameplay".to_utf8_buffer()
	var reads_before := adapter.snapshot_reads
	service._process(0)
	check(service._dirty and provider.writes == 0 and adapter.snapshot_reads == reads_before, "scheduled backup retains dirty flag and never samples unconfirmed gameplay bytes")
	check((await service.upload_local()).status == "busy" and provider.writes == 0 and adapter.snapshot_reads == reads_before, "manual backup also waits before sampling unconfirmed gameplay bytes")
	provider.barrier.state = "confirmed"
	service._process(0)
	check(provider.writes == 1 and not service._dirty, "confirmed gameplay releases pending automatic backup")
	service.dispose()
	service.free()
	provider.free()
	cases.append("gameplay_pending_blocks_existing_cloud_backup")

func test_screen(viewport_size: Vector2i, cloud: bool) -> void:
	root.size = viewport_size
	var provider := Provider.new()
	provider.initial_state = "unknown"
	root.add_child(provider)
	var adapter := Adapter.new()
	adapter.bytes = PackedByteArray()
	var service := make_service(provider, adapter)
	set_cloud(service, provider)
	var screen := Screen.new()
	screen.configure(service, {"layout": "cover", "sourceLayout": "rows", "title": "旅程", "subtitle": "",
		"eyebrow": "", "showTimestamps": false, "showLocalDetails": false, "coverTopInsetRatio": 0.05})
	var completions_before := screen_completions.size()
	screen.completed.connect(func(value: Dictionary): screen_completions.append(value))
	root.add_child(screen)
	for frame in 4:
		await process_frame
	if cloud:
		screen.find_child("CloudSourceTab", true, false).pressed.emit()
		screen.find_child("UseCloud_cloud-a", true, false).pressed.emit()
	else:
		screen.find_child("StartNew", true, false).pressed.emit()
	for frame in 4:
		await process_frame
	check(screen_completions.size() == completions_before, "screen remains open for unconfirmed save %s/%s" % [viewport_size, cloud])
	var status: Label = screen.find_child("SelectionStatus", true, false)
	var retry: Button = screen.find_child("RetryPersistence", true, false)
	check(status.is_visible_in_tree() and status.text.contains("尚未确认"), "unknown visible on selected source %s/%s" % [viewport_size, cloud])
	check(retry.is_visible_in_tree() and not retry.disabled and retry.size.y >= 48, "confirmation retry has enabled touch target %s/%s" % [viewport_size, cloud])
	check(retry.get_global_rect().position.y >= 0 and retry.get_global_rect().end.y <= viewport_size.y, "retry stays inside viewport %s/%s" % [viewport_size, cloud])
	check(screen.find_child("StartNew", true, false).disabled and screen.find_child("UseCloud_cloud-a", true, false).disabled and screen.find_child("LocalSourceTab", true, false).disabled, "all replacement/source buttons locked %s/%s" % [viewport_size, cloud])
	screen.find_child("StartNew", true, false).pressed.emit()
	check(adapter.creates + adapter.imports == 1, "even programmatic duplicate click cannot rewrite %s/%s" % [viewport_size, cloud])
	retry.pressed.emit()
	check(service.snapshot().persistence.state == "verifying" and not retry.visible, "retry changes only confirmation state %s/%s" % [viewport_size, cloud])
	provider.settle("confirmed")
	provider.settle("confirmed")
	check(screen_completions.size() == completions_before + 1, "asynchronous confirmation completes screen exactly once %s/%s" % [viewport_size, cloud])
	check(adapter.creates + adapter.imports == 1 and provider.begins == 1, "screen retry retains original write generation %s/%s" % [viewport_size, cloud])
	screen.queue_free()
	await process_frame
	service.dispose()
	service.free()
	provider.free()
	cases.append("screen_%s_%s" % [viewport_size, "cloud" if cloud else "new"])
