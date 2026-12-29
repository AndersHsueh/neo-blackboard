// macOS local acceptance fixture. Only trusted hosts choose this script.
// Run the submitted CLI with isolated Python, restricted system access and synthetic stdin.
import { spawn } from "node:child_process";
import { once } from "node:events";
const input=await Bun.stdin.json();
if(input.submissions.length!==1) throw Error("expected one runnable program");
const {artifact,version}=input.submissions[0];
if(!artifact.includes("\n") || artifact.includes("```")) throw Error("submit plain Python source with real line breaks");
const policy=`(version 1)(allow default)(deny network*)(deny process-fork)(deny file-write*)(deny file-read* (subpath "/Users")(subpath "/private/tmp")(subpath "/Volumes")(subpath "/private/var/folders"))`;
const child=spawn("/usr/bin/sandbox-exec",["-p",policy,"/Library/Developer/CommandLineTools/usr/bin/python3","-ISBu","-c",artifact,"2","1"],{cwd:"/",env:{LANG:"en_US.UTF-8"}});
let out="",errors="";
const fail=(msg:string)=>{child.kill("SIGKILL");throw Error(msg+" "+out.slice(-300)+" "+errors.slice(-300))};
const timer=setTimeout(()=>fail("timeout"),9500);
child.stdin.on("error",()=>{});
child.stdout.on("data",buf=>{out+=buf; if(out.length>50000)fail("too much output")});
child.stderr.on("data",buf=>{errors=(errors+buf).slice(-600)});
const ended=once(child,"exit");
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
 const [code]=await ended;
 if(code!==0 || errors)fail("unclean exit");
 console.log(version,"PASS start, pause, resume, auto rest, next focus, history, quit");
}finally{clearTimeout(timer);child.kill("SIGKILL")}
export {};
