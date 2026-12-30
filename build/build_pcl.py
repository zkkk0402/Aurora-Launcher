"""Two-pass hybrid build for PCL (net48 VB WPF) on this machine.

Pass 1 (native CLR4 MSBuild): XAML -> .g.vb + non-local BAML + partial .g.resources
Stage 1 (Roslyn dotnet build): compile VB + pass1 BAML -> temporary type assembly
Pass 2 (native CLR4 MSBuild): remaining local-type XAML -> BAML using stage-1 assembly
Stage 2 (Roslyn dotnet build): compile VB with complete .g.resources -> final exe
"""
from __future__ import annotations

import sys
from pathlib import Path

import os
ROOT = Path(__file__).resolve().parent.parent
PCL = ROOT / "PCL-Aurora" / "PCL-main"
VBPROJ = PCL / "Plain Craft Launcher 2" / "Plain Craft Launcher 2.vbproj"
TOOL = ROOT / ".build"
TOOL.mkdir(exist_ok=True)
FX_DIR = Path(os.environ["WINDIR"]) / "Microsoft.NET" / "Framework64" / "v4.0.30319"

def build_env():
    return dict(os.environ)

sys.path.insert(0, str(TOOL))
import subprocess

PCL_DIR = VBPROJ.parent
OBJ = PCL_DIR / "obj" / "Debug"
BIN_EXE = PCL_DIR / "bin" / "Plain Craft Launcher 2.exe"
G_RES = OBJ / "Plain Craft Launcher 2.g.resources"


def run(cmd: list[str], cwd: Path, env: dict, label: str, log_name: str) -> str:
    print(f"=== {label} ===", flush=True)
    r = subprocess.run(cmd, cwd=str(cwd), env=env, capture_output=True)
    raw = r.stdout + r.stderr
    text = raw.decode("utf-8", errors="replace")
    (TOOL / log_name).write_text(text, encoding="utf-8")
    print(f"{label} exit: {r.returncode}", flush=True)
    for line in text.splitlines():
        low = line.lower()
        if " error " in f" {low} " or "error msb" in low or "error mc" in low or "error bc" in low:
            print(line[:360], flush=True)
    if r.returncode != 0:
        print("\n".join(text.splitlines()[-35:]), flush=True)
    return r.returncode, text


def build_csharp_deps(env: dict) -> int:
    for proj in (
        PCL / "MeloongCore" / "Shared" / "MeloongCore.csproj",
        PCL / "MeloongCore" / "Wpf" / "MeloongCore.Wpf.csproj",
        PCL / "PCLCS" / "PCLCS.csproj",
    ):
        cmd = ["dotnet", "build", str(proj), "-c", "Debug", "-m:1", "-v:m"]
        code, _ = run(cmd, proj.parent, env, f"C# deps ({proj.name})", "aurora-csharp.log")
        if code != 0:
            return code
    return 0


def roslyn_vb(env: dict, label: str, log_name: str) -> int:
    # Force CoreCompile to relink the updated .g.resources without running Clean (Clean deletes .g.vb).
    for p in (
        OBJ / "Plain Craft Launcher 2.exe",
        OBJ / "Plain Craft Launcher 2.pdb",
        BIN_EXE,
    ):
        if p.exists():
            p.unlink()
    cmd = [
        "dotnet", "build", str(VBPROJ),
        "-c", "Debug", "-m:1",
        "-p:BuildProjectReferences=false",
        "-p:DefineConstants=RELEASE",
        "-v:m",
    ]
    code, _ = run(cmd, PCL_DIR, env, label, log_name)
    return code


def native_xaml(env: dict, targets: list[str], extra_props: list[str], label: str, log_name: str) -> int:
    args = [
        str(FX_DIR / "MSBuild.exe"),
        str(VBPROJ),
        "/t:" + ";".join(targets),
        "/p:Configuration=Debug",
        "/p:BuildProjectReferences=false",
        "/p:ImplicitlyExpandDesignTimeFacades=true",
        "/p:Language=VB",
        "/p:DefaultLanguageSourceExtension=.vb",
        "/p:MarkupCompilePass1DependsOn=ResolveReferences",
        "/p:BuildingProject=true",
        "/p:DesignTimeBuild=false",
        "/p:AlwaysCompileMarkupFilesInSeparateDomain=false",
        "/p:DefineConstants=RELEASE",
        "/p:CustomAfterMicrosoftCommonTargets=" + str(PCL / "Directory.Build.targets"),
        *extra_props,
        "/m:1",
        "/nologo",
        "/v:m",
    ]
    code, _ = run(args, PCL_DIR, env, label, log_name)
    return code


def main() -> int:
    env = build_env()
    if build_csharp_deps(env) != 0:
        return 1

    # Clean only generated XAML artifacts (never run MSBuild Clean on the hybrid project).
    for pattern in ("*.g.vb", "*.baml"):
        for p in OBJ.rglob(pattern):
            try:
                p.unlink()
            except OSError as e:
                print(f"warning: cannot remove {p}: {e}")
    for p in list(OBJ.glob("*_MarkupCompile.*")) + [G_RES]:
        if p.exists():
            try:
                p.unlink()
            except OSError:
                pass

    code = native_xaml(
        env,
        ["MarkupCompilePass1", "FileClassification", "MainResourcesGeneration"],
        ["/p:MarkupCompilePass1DependsOn=ResolveReferences"],
        "XAML Pass 1", "aurora-xaml-pass1.log",
    )
    if code != 0:
        return code

    code = roslyn_vb(env, "Roslyn VB stage 1", "aurora-roslyn-1.log")
    if code != 0:
        return code

    if G_RES.exists():
        G_RES.unlink()
    code = native_xaml(
        env,
        ["AuroraPass2Prepare", "ResolveReferences", "MarkupCompilePass2", "FileClassification", "MainResourcesGeneration"],
        ["/p:_RequireMCPass2ForMainAssembly=true"],
        "XAML Pass 2", "aurora-xaml-pass2.log",
    )
    if code != 0:
        return code

    baml_count = len(list(OBJ.rglob("*.baml")))
    print(f"BAML count after pass 2: {baml_count}", flush=True)
    if baml_count < 60:
        print("ERROR: too few BAML files generated; pass 2 incomplete", flush=True)
        return 1

    code = roslyn_vb(env, "Roslyn VB stage 2 (final)", "aurora-roslyn-2.log")
    if code != 0:
        return code
    print(f"Built: {BIN_EXE} ({BIN_EXE.stat().st_size} bytes)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
