export const ACCOUNT_ID:string;
export const PRIMARY:string;
export const FALLBACKS:string[];
export interface CatalogModel {id:string;name:string;api:string;reasoning:boolean;input:string[];contextWindow:number;maxTokens:number;compat?:{supportsTools:boolean};}
export interface CatalogProvider {baseUrl:string;api:string;apiKey:{source:string;provider:string;id:string};authHeader:boolean;headers:Record<string,string>;models:CatalogModel[];}
export interface ModelConfig {models:{mode:string;providers:Record<string,CatalogProvider>};agents:{defaults:{model:{primary:string;fallbacks:string[]};models:Record<string,{alias:string}>}};}
export function providerFor(model:{id:string;api?:string}):string;
export function aliasFor(model:{id:string;name:string;api?:string}):string;
export function buildSopsutilModels(external:unknown,workers:unknown,options?:{asOf?:string;requireDefaults?:boolean}):ModelConfig;
export function fetchCatalogRows(token:string|undefined,fetchImpl?:typeof fetch,options?:{timeoutMS?:number;maxPages?:number}):Promise<{external:unknown[];workers:unknown[]}>;
