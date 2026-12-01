// Files the app writes into the user's GitHub build repository.
export const PIPELINE_VERSION = "1";

export const WORKFLOW_YML = `name: port
on:
  workflow_dispatch:
    inputs:
      mode:
        required: true
      src:
        required: true
      tgt:
        required: true
permissions:
  contents: write
jobs:
  run:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '25'
      - uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: current
      - name: Port
        run: python3 .porter/porter.py "@{{ inputs.mode }}"
        env:
          SRC_VER: "@{{ inputs.src }}"
          TGT_VER: "@{{ inputs.tgt }}"
      - name: Save
        if: always()
        run: |
          git config user.name "mod-porter"
          git config user.email "mod-porter@users.noreply.github.com"
          git add -A
          git commit -m "porter @{{ inputs.mode }}" || true
          git push origin HEAD:@{{ github.ref_name }}
`.replaceAll("@{{", "${{");

export const GITIGNORE = `remap/
decomp/
vf.jar
**/.gradle/
project/build/
`;

export const PORTER_PY = String.raw`import json, os, sys, re, subprocess, zipfile, shutil, glob, urllib.request, traceback

MODE = sys.argv[1] if len(sys.argv) > 1 else "build"
SRC = os.environ.get("SRC_VER", "").strip()
TGT = os.environ.get("TGT_VER", "").strip()
ROOT = os.getcwd()


def status(**kw):
    s = {}
    if os.path.exists("status.json"):
        with open("status.json", encoding="utf-8") as f:
            s = json.load(f)
    if "msg" in kw:
        log = s.get("log", [])
        log.append(kw.pop("msg"))
        s["log"] = log[-80:]
    s.update(kw)
    with open("status.json", "w", encoding="utf-8") as f:
        json.dump(s, f, indent=1, ensure_ascii=False)


def http(u):
    req = urllib.request.Request(u, headers={"User-Agent": "mc-mod-porter"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def vkey(v):
    return [int(x) if x.isdigit() else 0 for x in re.split(r"[.+]", v)]


def maven_versions(path):
    x = http("https://maven.fabricmc.net/" + path + "/maven-metadata.xml").decode()
    return re.findall(r"<version>([^<]+)</version>", x)


def unobf(v):
    try:
        return int(v.split(".")[0]) >= 26
    except Exception:
        return False


def versions_for(mc):
    games = [g["version"] for g in json.loads(http("https://meta.fabricmc.net/v2/versions/game"))]
    if mc not in games:
        raise Exception("Fabric пока не поддерживает Minecraft " + mc)
    loader = json.loads(http("https://meta.fabricmc.net/v2/versions/loader"))[0]["version"]
    fapi = [v for v in maven_versions("net/fabricmc/fabric-api/fabric-api") if v.endswith("+" + mc)]
    loom = [v for v in maven_versions("net/fabricmc/fabric-loom") if re.fullmatch(r"[0-9.]+", v)]
    loom.sort(key=vkey)
    return {"loader": loader, "fapi": fapi[-1] if fapi else None, "loom": loom[-1]}


def write_project(d, mc, v, extra=""):
    os.makedirs(d, exist_ok=True)
    u = unobf(mc)
    plugin = "net.fabricmc.fabric-loom" if u else "fabric-loom"
    mod = "implementation" if u else "modImplementation"
    lines = ["plugins {", "    id '%s' version '%s'" % (plugin, v["loom"]), "}", "",
             "version = '1.0.0'", "group = 'ported'", "",
             "repositories { mavenCentral() }", "", "dependencies {",
             "    minecraft 'com.mojang:minecraft:%s'" % mc]
    if not u:
        lines.append("    mappings loom.officialMojangMappings()")
    lines.append("    %s 'net.fabricmc:fabric-loader:%s'" % (mod, v["loader"]))
    if v["fapi"]:
        lines.append("    %s 'net.fabricmc.fabric-api:fabric-api:%s'" % (mod, v["fapi"]))
    if extra:
        lines.append(extra)
    lines += ["}", "",
              "tasks.withType(JavaCompile).configureEach { it.options.release = %s; it.options.encoding = 'UTF-8' }" % ("25" if u else "21"), ""]
    with open(d + "/build.gradle", "w") as f:
        f.write("\n".join(lines))
    with open(d + "/settings.gradle", "w") as f:
        f.write("pluginManagement {\n    repositories {\n        maven { url = 'https://maven.fabricmc.net/' }\n        gradlePluginPortal()\n    }\n}\nrootProject.name = 'ported-mod'\n")
    with open(d + "/gradle.properties", "w") as f:
        f.write("org.gradle.jvmargs=-Xmx4G\n")


def jar_mod_id(p):
    try:
        with zipfile.ZipFile(p) as z:
            return json.loads(z.read("fabric.mod.json").decode("utf-8")).get("id")
    except Exception:
        return None


def prepare():
    status(stage="preparing", msg="Читаю мод")
    with zipfile.ZipFile("input.jar") as z:
        meta = json.loads(z.read("fabric.mod.json").decode("utf-8"))
    mod_id = meta.get("id")
    status(modName=meta.get("name") or mod_id, modId=mod_id)
    sv = versions_for(SRC)
    tv = versions_for(TGT)
    status(msg="Fabric для %s: loader %s, Fabric API %s" % (TGT, tv["loader"], tv["fapi"] or "не найден"))

    shutil.rmtree("remap", ignore_errors=True)
    write_project("remap", SRC, sv, "    modCompileOnly files('input.jar')")
    shutil.copy("input.jar", "remap/input.jar")
    status(stage="remapping", msg="Перевожу названия в коде на Mojang mappings")
    r = subprocess.run(["gradle", "compileJava", "--no-daemon"], cwd="remap", capture_output=True, text=True)
    if r.returncode != 0:
        raise Exception("Не удалось подготовить мод:\n" + (r.stdout + r.stderr)[-3000:])
    cands = [p for p in glob.glob("remap/**/*.jar", recursive=True) + glob.glob(os.path.expanduser("~/.gradle/caches/fabric-loom/**/*.jar"), recursive=True)
             if "remapped" in p.lower() and jar_mod_id(p) == mod_id]
    if not cands:
        raise Exception("Не нашёл переведённую версию мода после ремапа")
    remapped = cands[0]

    status(stage="decompiling", msg="Декомпилирую мод")
    with open("vf.jar", "wb") as f:
        f.write(http("https://repo1.maven.org/maven2/org/vineflower/vineflower/1.11.1/vineflower-1.11.1.jar"))
    shutil.rmtree("decomp", ignore_errors=True)
    os.makedirs("decomp")
    subprocess.run(["java", "-jar", "vf.jar", "-dgs=1", remapped, "decomp"], check=True, capture_output=True)
    for j in glob.glob("decomp/*.jar"):
        with zipfile.ZipFile(j) as z:
            z.extractall("decomp")
        os.remove(j)

    shutil.rmtree("project", ignore_errors=True)
    jdir = "project/src/main/java"
    rdir = "project/src/main/resources"
    count = 0
    for p in glob.glob("decomp/**/*.java", recursive=True):
        rel = os.path.relpath(p, "decomp")
        os.makedirs(os.path.dirname(os.path.join(jdir, rel)), exist_ok=True)
        shutil.copy(p, os.path.join(jdir, rel))
        count += 1
    mixin_files = []
    m = meta.get("mixins") or []
    for e in m:
        mixin_files.append(e if isinstance(e, str) else e.get("config"))
    with zipfile.ZipFile("input.jar") as z:
        for n in z.namelist():
            if n.endswith("/") or n.endswith(".class") or n.startswith("META-INF/jars/") or n == "META-INF/MANIFEST.MF":
                continue
            if "refmap" in n or n.endswith((".SF", ".RSA", ".DSA")):
                continue
            out = os.path.join(rdir, n)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            with open(out, "wb") as f:
                f.write(z.read(n))
    fm = os.path.join(rdir, "fabric.mod.json")
    meta.pop("jars", None)
    dep = meta.get("depends") or {}
    dep["minecraft"] = "~" + TGT
    dep["fabricloader"] = ">=" + tv["loader"]
    dep["java"] = ">=21"
    meta["depends"] = dep
    with open(fm, "w", encoding="utf-8") as f:
        json.dump(meta, f, indent=2, ensure_ascii=False)
    for mf in mixin_files:
        if not mf:
            continue
        p = os.path.join(rdir, mf)
        if os.path.exists(p):
            with open(p, encoding="utf-8") as f:
                c = json.load(f)
            c.pop("refmap", None)
            c["compatibilityLevel"] = "JAVA_21"
            with open(p, "w", encoding="utf-8") as f:
                json.dump(c, f, indent=2)
    write_project("project", TGT, tv)
    status(attempt=1, msg="Получено файлов кода: %d. Перехожу к сборке под %s" % (count, TGT))
    build()


def build():
    s = json.load(open("status.json", encoding="utf-8"))
    attempt = s.get("attempt", 1)
    status(stage="building", msg="Сборка, попытка %d" % attempt)
    r = subprocess.run(["gradle", "build", "--no-daemon", "-x", "test"], cwd="project", capture_output=True, text=True)
    out = r.stdout + r.stderr
    if r.returncode == 0:
        jars = [j for j in glob.glob("project/build/libs/*.jar") if not j.endswith("-sources.jar")]
        os.makedirs("output", exist_ok=True)
        shutil.copy(jars[0], "output/mod.jar")
        status(stage="success", errors=[], errorCount=0, msg="Готово! Мод собран под " + TGT)
        return
    errs = []
    for m in re.finditer(r"^(\S+\.java):(\d+): error: (.+)$", out, re.M):
        errs.append({"file": os.path.relpath(m.group(1), ROOT), "line": int(m.group(2)), "message": m.group(3)})
    if not errs:
        errs = [{"file": "", "line": 0, "message": out[-3000:]}]
    status(stage="build_failed", errors=errs[:80], errorCount=len(errs), msg="Сборка не прошла, ошибок: %d" % len(errs))


try:
    if MODE == "prepare":
        prepare()
    else:
        build()
except Exception as e:
    traceback.print_exc()
    status(stage="error", message=str(e)[:4000], msg="Ошибка: " + str(e)[:300])
`;
