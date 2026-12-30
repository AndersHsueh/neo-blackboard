// Local acceptance fixture for the timer CLI. Only trusted hosts choose this script.
// Run the submitted CLI with isolated Python, restricted system access and synthetic stdin.
// Sandbox: sandbox-exec on darwin, bubblewrap on Linux, or a timeout-only plain
// child process (labelled 未沙箱) when bubblewrap is unavailable.
import { spawn } from "node:child_process";
import { bwrapArgv, chooseSandbox, findPython, sandboxNote, SANDBOX_EXEC } from "./sandbox";
const input=await Bun.stdin.json();
if(input.submissions.length!==1) throw Error("expected one runnable program");
const {artifact,version}=input.submissions[0];
if(!artifact.includes("\n") || artifact.includes("```")) throw Error("submit plain Python source with real line breaks");
const choice=chooseSandbox();
const python=choice.kind==="sandbox-exec" ? "/Library/Developer/CommandLineTools/usr/bin/python3" : findPython();
const pythonArgs=[python,"-ISBu","-c",artifact,"2","1"];
let command:string, args:string[];
if(choice.kind==="sandbox-exec"){
 const policy=`(version 1)(allow default)(deny network*)(deny process-fork)(deny file-write*)(deny file-read* (subpath "/Users")(subpath "/private/tmp")(subpath "/Volumes")(subpath "/private/var/folders"))`;
 command=SANDBOX_EXEC; args=["-p",policy,...pythonArgs];
}else if(choice.kind==="bwrap"){
 const wrapped=bwrapArgv(Bun.which("bwrap")!,[...pythonArgs],{unshareNet:true,cwd:"/",env:{LANG:"en_US.UTF-8"}});
 command=wrapped[0]!; args=wrapped.slice(1);
}else{command=python; args=pythonArgs.slice(1)}
// Unsandboxed fallback runs in its own process group so descendants can be killed together.
const grouped=choice.kind==="none";
const child=spawn(command,args,{cwd:"/",detached:grouped,env:choice.kind==="sandbox-exec"?{LANG:"en_US.UTF-8"}:{LANG:"en_US.UTF-8",PATH:process.env.PATH??"/usr/bin:/bin"},stdio:["pipe","pipe","pipe"]});
let out="",errors="";
const killAll=()=>{if(grouped&&child.pid){try{process.kill(-child.pid,"SIGKILL");return}catch{}}child.kill("SIGKILL")};
const fail=(msg:string)=>{killAll();throw Error(msg+" "+out.slice(-300)+" "+errors.slice(-300))};
const timer=setTimeout(()=>fail("timeout"),9500);
child.stdin.on("error",()=>{});
child.stdout.on("data",buf=>{out+=buf; if(out.length>50000)fail("too much output")});
child.stderr.on("data",buf=>{errors=(errors+buf).slice(-600)});
// Resolve on exit rather than close so a descendant holding stdout cannot stall the checker.
const ended=new Promise<number|null>((resolve,reject)=>{child.on("exit",code=>resolve(code));child.on("error",reject)});
ended.catch(()=>{});
async function send(command:string,wait:number){
 if(child.exitCode!==null||child.signalCode) fail("early exit");
 child.stdin.write(command+"\n");
 await Bun.sleep(wait);
}
try{
 await Bun.sleep(400);
 await send("start",400);
 await send("pause",2300);
 await send("status",100);
 if(!out.includes("paused")||out.includes("rest"))fail("pause did not freeze focus");
 await send("resume",1900);
 await send("status",100);
 if(!out.includes("rest"))fail("missing automatic rest");
 const before=out.length;
 await send("status",1050);
 await send("status",100);
 await send("history",100);
 if(!out.slice(before).includes("focus")||!out.includes("completed=1"))fail("missing next focus or completed=1");
 await send("quit",50);
 const code=await ended;
 if(code!==0 || errors)fail("unclean exit");
 console.log(version,"PASS start, pause, resume, auto rest, next focus, history, quit"+sandboxNote(choice));
}finally{clearTimeout(timer);killAll()}
export {};
