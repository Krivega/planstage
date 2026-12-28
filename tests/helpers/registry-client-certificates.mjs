import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function authority(root,name) {
  const config = join(root,name+".cnf");
  writeFileSync(config,`[req]
distinguished_name = dn
x509_extensions = extensions
prompt = no
[dn]
CN = ${name}
[extensions]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
`);
  return execFileSync("openssl",["req","-new","-x509","-sha256","-newkey","ec","-pkeyopt",
    "ec_paramgen_curve:prime256v1","-nodes","-days","30","-keyout",name+".key","-config",config],
    {cwd:root,encoding:"utf8",stdio:["ignore","pipe","pipe"]});
}

export function issue(root,csr,{usage="clientAuth",issuer="client",duration=3600,cn="north-reader-123"} = {},time) {
  const utc = ms => new Date(ms).toISOString().replace(/[-:T]/g,"").slice(2,14)+"Z";
  const start = time-10000;
  writeFileSync(join(root,"index"),"");
  writeFileSync(join(root,"serial"),"01\n");
  writeFileSync(join(root,"client.cnf"),`[ca]
default_ca = test
[test]
database = index
new_certs_dir = .
certificate = ${issuer}.pem
private_key = ${issuer}.key
serial = serial
default_md = sha256
policy = names
x509_extensions = usage
[names]
commonName = supplied
[usage]
basicConstraints = critical,CA:false
extendedKeyUsage = ${usage}
`);
  return execFileSync("openssl",["ca","-in","-","-batch","-notext","-config","client.cnf","-subj","/CN="+cn,
    "-startdate",utc(start),"-enddate",utc(start+1000*duration)],{cwd:root,input:csr,encoding:"utf8",stdio:"pipe"});
}
