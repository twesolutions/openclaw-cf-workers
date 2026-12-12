import {readFile, writeFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {buildSopsutilModels} from '../src/sopsutil/model-catalog.mjs';
export * from '../src/sopsutil/model-catalog.mjs';

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [externalPath,workersPath,outputPath,asOf]=process.argv.slice(2);
 if(!externalPath||!workersPath||!outputPath)throw new Error('usage: node scripts/build-sopsutil-models.mjs external.json workers.json output.json [as-of]');
 const [external,workers]=await Promise.all([readFile(externalPath,'utf8'),readFile(workersPath,'utf8')]);
 const config=buildSopsutilModels(JSON.parse(external),JSON.parse(workers),asOf?{asOf}:undefined);
 await writeFile(outputPath,JSON.stringify(config,null,2)+'\n');
 console.log(JSON.stringify({models:Object.values(config.models.providers).reduce((count,provider)=>count+provider.models.length,0),output:outputPath}));
}
