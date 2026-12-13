import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { atomicJson, child, digest, fail, physicalPath, readJson, sectionValue, walk } from './files.mjs';
import { targets, retiredTargetMessage } from '../platforms.mjs';
import { validateToolPaths } from './environment.mjs';
import { resolveResourcePreparation, validateHookScript, validateResourcePipelines } from './resource-pipeline.mjs';
import { validateExternalAssets } from './external-assets.mjs';
import { validateResourceBudgets } from './resource-report.mjs';
import { validateWebShell } from './web-shell.mjs';
import { validateTexturePolicy } from './texture-policy.mjs';
import { validateRuntimeConfig } from './runtime-dev.mjs';

export const PROJECT_FILE = 'fwb.project.json';
const TARGETS = targets.map(target => target.id);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, label, max = 240) => { if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) fail('invalid-config', `${label} must be a nonempty string.`); };

export function validateConfig(config) {
  if (!plain(config) || config.schemaVersion !== 1) fail('invalid-config', 'Expected FWB schemaVersion 1.');
  const keys = ['schemaVersion', 'name', 'version', 'buildNumber', 'godot', 'targets', 'profiles', 'runtimeAddon', 'runtime', 'resourcePipelines', 'externalAssets', 'webShell', 'texturePolicy', 'exclude', 'timeoutSeconds'];
  for (const key of Object.keys(config)) if (!keys.includes(key)) fail('invalid-config', `Unknown project setting: ${key}`);
  text(config.name, 'name'); text(config.version, 'version', 80);
  if (!Number.isSafeInteger(config.buildNumber) || config.buildNumber < 1) fail('invalid-config', 'buildNumber must be a positive safe integer.');
  if (!plain(config.godot)) fail('invalid-config', 'godot is required.');
  validateToolPaths(config.godot);
  validateResourcePipelines(config.resourcePipelines);
  validateTexturePolicy(config.texturePolicy, 'texturePolicy');
  validateRuntimeConfig(config.runtime);
  if (config.godot.version !== undefined && !/^4\.\d+\.\d+$/.test(config.godot.version)) fail('invalid-config', 'godot.version must be an exact Godot 4 version.');
  if (!plain(config.targets) || !Object.keys(config.targets).length) fail('invalid-config', 'At least one target is required.');
  for (const [id, target] of Object.entries(config.targets)) {
    const retired = retiredTargetMessage(id);
    if ((!TARGETS.includes(id) && !retired) || !plain(target)) fail('invalid-config', `Invalid target: ${id}`);
    if (target.enabled !== undefined && typeof target.enabled !== 'boolean') fail('invalid-config', `${id}.enabled must be boolean.`);
    if (retired && target.enabled !== false) fail('retired-target', retired);
    if (target.preset !== undefined) text(target.preset, `${id}.preset`, 100);
    for (const hook of ['prepareScript', 'finalizeScript', 'convertScript', 'deliveryValidationScript']) if (target[hook] !== undefined) validateHookScript(target[hook], `${id}.${hook}`);
    if (target.convertScript !== undefined && id !== 'wechat-minigame') fail('invalid-config', 'convertScript is only supported for wechat-minigame.');
    resolveResourcePreparation(config, id);
    validateResourceBudgets(target, id);
    validateTexturePolicy(target.texturePolicy, `${id}.texturePolicy`);
    if (target.maxBytes !== undefined && (!Number.isSafeInteger(target.maxBytes) || target.maxBytes < 1)) fail('invalid-config', `${id}.maxBytes must be positive.`);
    if (target.godot !== undefined) validateToolPaths(target.godot);
    for (const key of ['sdkPath', 'sdkVersion', 'androidSdkPath', 'javaHome', 'exportPlatform', 'applicationId', 'teamId']) if (target[key] !== undefined) text(target[key], `${id}.${key}`, 2048);
    if (target.signing !== undefined) {
      if (!plain(target.signing) || Object.keys(target.signing).some(key => !['keystorePath', 'userEnv', 'passwordEnv'].includes(key))) fail('invalid-config', '签名仅支持证书路径和凭据环境变量名称。');
      for (const [key, value] of Object.entries(target.signing)) { text(value, key, 2048); if (key.endsWith('Env') && !/^[A-Z_][A-Z0-9_]*$/.test(value)) fail('invalid-config', '凭据引用必须是环境变量名称。'); }
    }
    if (target.upload !== undefined && (!plain(target.upload) || Object.keys(target.upload).some(key => !['provider', 'packagePath', 'toolVersion', 'applicationId', 'robot', 'privateKeyPathEnv', 'notes', 'timeoutSeconds', 'acceptance'].includes(key)))) fail('invalid-config', '上传配置仅支持工具设置及凭据引用，不接受密码或令牌。');
  }
  validateExternalAssets(config);
  validateWebShell(config);
  if (!plain(config.profiles) || !Object.keys(config.profiles).length) fail('invalid-config', 'profiles is required.');
  for (const [name, profile] of Object.entries(config.profiles)) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || !plain(profile) || typeof profile.release !== 'boolean') fail('invalid-config', `Invalid profile: ${name}`);
    if (Object.keys(profile).some(key => !['release'].includes(key))) fail('invalid-config', `Unknown profile option: ${name}`);
  }
  if (config.runtimeAddon !== undefined && typeof config.runtimeAddon !== 'boolean') fail('invalid-config', 'runtimeAddon must be boolean.');
  if (config.exclude !== undefined && (!Array.isArray(config.exclude) || config.exclude.some(item => typeof item !== 'string' || !item || item.includes('*')))) fail('invalid-config', 'exclude is an array of exact relative paths or directories.');
  if (config.timeoutSeconds !== undefined && (!Number.isInteger(config.timeoutSeconds) || config.timeoutSeconds < 10 || config.timeoutSeconds > 3600)) fail('invalid-config', 'timeoutSeconds must be 10..3600.');
  return config;
}

// Only the two registered component mounts can point outside the game.
// All other input paths, including files inside a mount, remain physical.
export function workbenchMounts(root) {
  const manifest = child(root, 'fw.workspace.json');
  const mounts = new Map();
  if (!fs.existsSync(manifest)) return mounts;
  const workspace = readJson(manifest);
  if (workspace.componentSource !== 'workbench') return mounts;
  const workbench = fileURLToPath(new URL('../../../', import.meta.url));
  for (const id of ['fwc', 'fwe']) {
    if (!workspace.components?.includes(id)) continue;
    const candidates = id === 'fwc' ? ['fw/fwc', 'fw', 'fwc'] : ['fw/fwe', 'fwe'];
    for (const relative of candidates) {
      const mount = path.join(root, relative);
      if (!fs.lstatSync(mount, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
      physicalPath(path.dirname(mount));
      const target = child(workbench, id);
      const linkTarget = path.resolve(path.dirname(mount), fs.readlinkSync(mount));
      if (path.relative(target, linkTarget) || path.relative(target, fs.realpathSync.native(mount)) || !fs.statSync(target).isDirectory()) {
        fail('unsafe-path', 'Unexpected workbench component mount: ' + mount);
      }
      mounts.set(relative, target);
    }
  }
  return mounts;
}

export function inputPath(root, relative, mounts) {
  if (typeof relative !== 'string') fail('unsafe-path', 'Use a project-relative path without traversal.');
  relative = relative.replaceAll('\\', '/');
  for (const [prefix, target] of mounts) {
    if (relative === prefix) return target;
    if (relative.startsWith(prefix + '/')) return child(target, relative.slice(prefix.length + 1));
  }
  return child(root, relative);
}

export function inputFiles(root, config = {}, mounts = workbenchMounts(root)) {
  const excluded = (config.exclude ?? []).map(value => value.replaceAll('\\', '/'));
  excluded.forEach(value => inputPath(root, value, mounts));
  function skip(relative) {
    const parts = relative.split('/');
    if (parts.some(part => ['.git', '.godot', '.local', '.fwb', 'node_modules', 'bin', 'obj', '.vs', '.idea'].includes(part))) return true;
    if (parts[0] === 'dist' || parts[0] === 'build') return true;
    const name = parts.at(-1);
    if (/\.import~RF[0-9a-f]+\.TMP$/i.test(name)) return true;
    if (name === '.env' || name.startsWith('.env.') || /\.(?:keystore|jks|p12|p8|pem|mobileprovision)$/i.test(name) || name === 'export_credentials.cfg') return true;
    return excluded.some(value => relative === value || relative.startsWith(value + '/'));
  }
  const files = walk(root, { skip: relative => mounts.has(relative) || skip(relative) });
  for (const [prefix, target] of mounts) {
    if (skip(prefix)) continue;
    const source = execFileSync('git', ['--no-optional-locks', 'ls-files', '-coz', '--exclude-standard'], {
      cwd: target, encoding: 'utf8', windowsHide: true,
    });
    for (const name of new Set(source.split('\0').filter(Boolean))) {
      const relative = prefix + '/' + name;
      if (skip(relative)) continue;
      const info = fs.lstatSync(child(target, name), { throwIfNoEntry: false });
      if (!info) continue;
      if (!info.isFile()) fail('unsafe-path', 'Expected a regular workbench source file: ' + name);
      files.push(relative);
      if (files.length > 200000) fail('too-many-files', 'Project exceeds the build file limit.');
    }
  }
  return mounts.size ? files.sort() : files;
}

export function inspectProject(root, config) {
  const projectText = fs.readFileSync(child(root, 'project.godot'), 'utf8');
  const mounts = workbenchMounts(root);
  const files = inputFiles(root, config, mounts);
  const features = sectionValue(projectText, 'application', 'config/features') ?? '';
  let runtime = features.includes('C#') ? 'csharp' : 'gdscript';
  let fwc;
  const fwConfig = child(root, 'fw.toml');
  if (fs.existsSync(fwConfig)) {
    const source = fs.readFileSync(fwConfig, 'utf8');
    runtime = sectionValue(source, 'runtime', 'game') ?? 'csharp';
    const generator = sectionValue(source, 'dotnet', 'fwgen');
    if (!generator) fail('fwc-generator-missing', 'fw.toml must identify [dotnet].fwgen before FWB can prepare this FWC project.');
    inputPath(root, generator, mounts);
    const generatorPath = path.resolve(root, generator);
    const component = path.resolve(path.dirname(generatorPath), '../..');
    if (!component.startsWith(root + path.sep)) fail('invalid-fwc-path', 'FWC generator must be inside the game project.');
    const spec = inputPath(root, path.relative(root, path.join(component, 'docs/spec.md')).split(path.sep).join('/'), mounts);
    const baselineGodotVersion = fs.existsSync(spec) ? fs.readFileSync(spec, 'utf8').match(/Godot[：:]\s*`(4\.\d+\.\d+)`/)?.[1] : undefined;
    fwc = { path: path.relative(root, component).replaceAll('\\', '/'), generator, runtime, baselineGodotVersion };
  }
  if (!['csharp', 'gdscript'].includes(runtime)) fail('invalid-runtime', 'FWC runtime must be csharp or gdscript.');
  return {
    runtime, renderer: sectionValue(projectText, 'rendering', 'renderer/rendering_method') ?? 'forward_plus',
    extensions: files.filter(file => file.endsWith('.gdextension')),
    usesThreads: files.some(file => file.endsWith('.gd') && /\bThread\s*\.\s*new\s*\(/.test(fs.readFileSync(inputPath(root, file, mounts), 'utf8'))),
    csharpFiles: files.filter(file => file.endsWith('.cs') && !file.startsWith(fwc?.path + '/')),
    fwc,
  };
}

export function readProject(value) {
  const root = physicalPath(value);
  if (!fs.existsSync(child(root, 'project.godot'))) fail('missing-godot-project', 'Select a folder containing project.godot.');
  const configFile = child(root, PROJECT_FILE);
  if (!fs.existsSync(configFile)) fail('missing-fwb-project', 'Run fwb init --project <game> first.');
  const config = validateConfig(readJson(configFile));
  return { root, configFile, config, revision: digest(fs.readFileSync(configFile)), inspection: inspectProject(root, config) };
}

export function initProject(value, options = {}) {
  const root = physicalPath(value);
  if (!fs.existsSync(child(root, 'project.godot'))) fail('missing-godot-project', 'FWB init requires an existing Godot project.');
  const configFile = child(root, PROJECT_FILE);
  if (fs.existsSync(configFile)) return { ...readProject(root), created: false };
  const config = {
    schemaVersion: 1, name: options.name ?? path.basename(root), version: '0.1.0', buildNumber: 1,
    godot: { executable: options.godot ?? process.env.GODOT_BIN ?? 'godot', ...(options.godotVersion ? { version: options.godotVersion } : {}) },
    runtimeAddon: false,
    targets: Object.fromEntries(targets.map(({ id, family, preset }) => [id, { enabled: true, ...(family === 'minigame' ? {} : { preset }) }])),
    profiles: { debug: { release: false }, release: { release: true } },
  };
  validateConfig(config);
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  return { ...readProject(root), created: true };
}

export function updateProject(root, config, expectedRevision) {
  const project = readProject(root);
  if (expectedRevision !== project.revision) fail('revision-conflict', 'Project configuration changed; reload before saving.');
  validateConfig(config);
  inspectProject(project.root, config);
  atomicJson(project.configFile, config);
  return readProject(project.root);
}
