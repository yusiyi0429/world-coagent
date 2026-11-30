import {createServer} from 'node:http';
const target='https://co-agent.example.com/meeting-coagent-demo/';
createServer((req,res)=>{res.writeHead(302,{Location:target,'Cache-Control':'no-store'});res.end();}).listen(4347,'127.0.0.1',()=>console.log('本地预览入口已指向服务器联调版'));
