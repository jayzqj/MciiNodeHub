'use strict';

if (!window.mcii && !window.__TAURI__?.core?.invoke && ['http:', 'https:'].includes(location.protocol)) {
  const sessionKey='mcii-local-web-session';
  const themeKey='mcii-local-web-theme';
  const storage=window.localStorage;
  const desktopOnly=()=>Promise.reject(new Error('此操作需要桌面版'));

  async function request(path,{method='GET',body,headers={}}={}) {
    const token=storage.getItem(sessionKey);
    const response=await fetch(path,{method,body:body===undefined ? undefined : JSON.stringify(body),headers:{
      'X-MCII-Client':'web',
      ...headers,...(token && {Authorization:'Bearer '+token}),...(body!==undefined && {'Content-Type':'application/json'})
    }});
    if (!response.ok && response.status!==304) {
      const error=await response.json().catch(()=>({}));
      if (response.status===401 && path==='/api/me') storage.removeItem(sessionKey);
      throw new Error(error.error || '请求失败 · HTTP '+response.status);
    }
    return response;
  }

  const json=async(path,options)=>(await request(path,options)).json();
  const text=async(path,options)=>(await request(path,options)).text();
  const write=(path,body,method='POST')=>json(path,{method,body});
  const pathFor=id=>'/api/sources/'+encodeURIComponent(id);

  window.mcii={
    setAvatar:avatar=>write('/api/me/avatar',{avatar},'PUT'),
    updateProfile:input=>write('/api/me/profile',input,'PUT'),
    changePassword:input=>write('/api/me/password',input,'PUT'),
    sendBindEmailCode:input=>write('/api/me/email/code',input,'POST'),
    bindEmail:input=>write('/api/me/email',input,'PUT'),
    unbindOAuth:provider=>request('/api/me/identities/'+encodeURIComponent(provider),{method:'DELETE'}).then(r=>r.json()),
    authOptions:()=>json('/api/auth/options'),
    oauthProviders:()=>json('/api/auth/oauth/providers'),
    async oauthStart(provider,link=false) {
      const data=await write('/api/auth/oauth/start',{provider,link:Boolean(link),webReturn:true},'POST');
      try {
        window.sessionStorage.setItem('mcii-web-oauth-pending',JSON.stringify({
          poll:data.poll,
          link:Boolean(link),
          provider,
          expiresAt:Date.now()+(data.expiresIn || 600)*1000
        }));
      } catch {}
      window.location.assign(data.url);
      return {poll:data.poll,expiresIn:data.expiresIn || 600,redirecting:true};
    },
    async oauthPoll(poll) {
      const res=await write('/api/auth/oauth/poll',{poll},'POST');
      if (res?.token) storage.setItem(sessionKey,res.token);
      return res;
    },
    clientRelease:()=>json('/api/client/release'),
    sendAuthEmailCode:input=>write('/api/auth/email/code',input,'POST'),
    async loginWithEmailCode(input) {
      const {token,user}=await write('/api/auth/login/code',input,'POST');
      storage.setItem(sessionKey,token);
      return user;
    },
    resetPassword:input=>write('/api/auth/password/reset',input,'POST'),
    isWeb:true,
    appearance:async()=>localStorage.getItem(themeKey) || 'system',
    setAppearance:async theme=>{ localStorage.setItem(themeKey,theme); return theme; },
    async auth(mode,input) {
      const {token,user}=await write('/api/auth/'+mode,input);
      storage.setItem(sessionKey,token);
      return user;
    },
    me:()=>storage.getItem(sessionKey) ? json('/api/me') : Promise.resolve(null),
    async logout() {
      await request('/api/auth/logout',{method:'POST'});
      storage.removeItem(sessionKey);
    },
    catalog:(mine,after,filters=null)=>{
      const params=new URLSearchParams({mine:mine?'1':'0'});
      if (after) params.set('after',after);
      if (filters && typeof filters==='object') {
        if (filters.country) params.set('country',filters.country);
        if (Array.isArray(filters.countries) && filters.countries.length) params.set('countries',filters.countries.join(','));
        if (filters.testRegion) params.set('testRegion',filters.testRegion);
        if (filters.provider) params.set('provider',filters.provider);
        if (filters.favorites) params.set('favorites','1');
        if (filters.exclusive) params.set('exclusive','1');
        if (filters.sort) params.set('sort',filters.sort);
        if (filters.q && String(filters.q).trim()) params.set('q',String(filters.q).trim());
        if (filters.page && Number(filters.page)>=1) params.set('page',String(Number(filters.page)));
      }
      return json('/api/catalog?'+params);
    },
    catalogCountries:()=>json('/api/catalog/countries'),
    sourceOptions:()=>json('/api/source-options'),
    providers:({query='',favorites=false}={})=>json('/api/providers?'+new URLSearchParams({
      q:query || '',
      favorites:favorites ? '1':'0'
    })),
    providerFavorite:(id,favorite)=>json('/api/providers/'+encodeURIComponent(id)+'/favorite',{method:favorite?'PUT':'DELETE'}),
    ruleProfiles:(id=null)=>json('/api/rule-profiles'+(id===null || id===undefined ? '' : '/'+encodeURIComponent(id))),
    saveRuleProfile:(id,input)=>write('/api/rule-profiles'+(id===null || id===undefined ? '' : '/'+encodeURIComponent(id)),input,id===null || id===undefined ? 'POST':'PUT'),
    deleteRuleProfile:id=>request('/api/rule-profiles/'+encodeURIComponent(id),{method:'DELETE'}).then(()=>null),
    subscriptionSelection:id=>json('/api/subscriptions/'+encodeURIComponent(id)+'/selection'),
    subscriptionYaml:id=>text('/api/subscriptions/'+encodeURIComponent(id)+'/yaml'),
    compositionYaml:input=>text('/api/compositions/yaml',{method:'POST',body:input}),
    details:(id,version,page,countries=null)=>{
      const params=new URLSearchParams({version,page,withNodes:'1'});
      if (Array.isArray(countries) && countries.length) params.set('countries',countries.map(c=>String(c).toUpperCase()).join(','));
      return json(pathFor(id)+'/details?'+params);
    },
    async pull(id,etag,refresh) {
      const path=pathFor(id);
      if (refresh) await write(path+'/refresh',{});
      const response=await request(path+'/nodes',{headers:etag ? {'If-None-Match':etag} : {}});
      return {etag:response.headers.get('etag'),version:Number(response.headers.get('x-source-version')),
        fetchedAt:response.headers.get('x-fetched-at'),nodes:response.status===304 ? null : await response.json()};
    },
    subscriptions:()=>json('/api/subscriptions'),
    save:(id,input)=>write('/api/subscriptions'+(id ? '/'+encodeURIComponent(id):''),input,id ? 'PUT':'POST'),
    deleteSub:id=>request('/api/subscriptions/'+encodeURIComponent(id),{method:'DELETE'}),
    rotateSubscription:id=>write('/api/subscriptions/'+encodeURIComponent(id)+'/rotate',{},'POST'),
    refreshSubscription:id=>write('/api/subscriptions/'+encodeURIComponent(id)+'/refresh',{},'POST'),
    copy:value=>navigator.clipboard.writeText(value),
    engineStatus:async()=>({installed:false}),
    engineMirrors:desktopOnly,
    appVersion:async()=>'1.0.7',
    onEngineMirrorProbe:()=>()=>{},
    updateMirrors:desktopOnly,
    updateCheck:desktopOnly,
    updateInstall:desktopOnly,
    onUpdateProgress:()=>()=>{},
    onProgress:()=>()=>{},
    onInstallProgress:()=>()=>{},
    onProxyStats:()=>()=>{},
    onProxyNodeDelay:()=>()=>{},
    onTestNodeResult:()=>()=>{},
    onAllNodesSyncProgress:()=>()=>{},
    settings:async()=>({testConcurrency:32,mixedPort:17890,outboundMode:'rule',closeBehavior:'ask'}),
    setSettings:async input=>input,
    proxyStatus:async()=>({running:false,mode:'rule',systemProxy:false,tunEnabled:false,tunElevated:false,mixedPort:17890,upRate:0,downRate:0,upTotal:0,downTotal:0,connections:0,telemetrySentCount:0}),
    proxyStart:desktopOnly,proxyStop:desktopOnly,proxySetMode:desktopOnly,proxySetSystemProxy:desktopOnly,proxySetTun:desktopOnly,proxyElevate:desktopOnly,proxyProxies:desktopOnly,proxySelect:desktopOnly,proxyTestGroup:desktopOnly,
    proxyPreviewGroups:(yaml,subscriptionId=null)=>write('/api/proxy-groups/preview',subscriptionId ? {subscriptionId} : {yaml},'POST'),
    proxyTestOfflineGroup:desktopOnly,proxyTestNode:desktopOnly,proxyReportNow:desktopOnly,
    origin:async()=>'',
    apiOriginInfo:async()=>({origin:location.origin,defaultOrigin:location.origin,isCustom:false,envLocked:true}),
    setApiOrigin:desktopOnly,
    allNodesSync:desktopOnly,
    allNodesSyncCancel:async()=>false,
    allNodesQuery:desktopOnly,
    allNodesPickAvailable:desktopOnly,
    allNodesTest:desktopOnly,
    allNodesResolveRows:desktopOnly,
    allNodesSyncLocalResults:async()=>({count:0}),
    allNodesGetResults:async()=>({}),
    allNodesClearResults:async()=>{},
    allNodesStorageInfo:desktopOnly,
    allNodesStorageOpen:desktopOnly,
    allNodesStoragePick:desktopOnly,
    allNodesStorageSet:desktopOnly,
    mirrorSyncInfo:async()=>({enabled:false,origin:'',syncUpstreamToken:true,adminUsername:'',hasSession:false}),
    mirrorSyncSave:desktopOnly,
    mirrorSyncTrigger:async()=>({triggered:false,reason:'disabled'}),
    localCompositionYaml:desktopOnly,
    packPrivateSubscription:desktopOnly,
    bootstrap:()=>json('/api/bootstrap'),
    sourceShares:id=>json(pathFor(id)+'/shares'),
    addSourceShare:(id,target)=>write(pathFor(id)+'/shares',{target},'POST'),
    removeSourceShare:(id,accountId)=>request(pathFor(id)+'/shares/'+encodeURIComponent(accountId),{method:'DELETE'}).then(()=>null),
    sourceEditInfo:id=>json(pathFor(id)+'/edit'),
    patchSource:(id,input)=>write(pathFor(id),input,'PATCH'),
    install:desktopOnly,test:desktopOnly,ticket:desktopOnly,report:desktopOnly,preview:desktopOnly,publish:desktopOnly,unpublish:desktopOnly,
    async downloadYaml(yamlText,filename='MCII-订阅.yaml') {
      const url=URL.createObjectURL(new Blob([yamlText],{type:'text/yaml;charset=utf-8'}));
      const download=document.createElement('a');
      download.href=url;
      download.download=filename;
      download.click();
      setTimeout(()=>URL.revokeObjectURL(url),5000);
      return true;
    },
    async saveTextFile(content,filename='MCII-订阅.txt') {
      const url=URL.createObjectURL(new Blob([content],{type:'text/plain;charset=utf-8'}));
      const download=document.createElement('a');
      download.href=url;
      download.download=filename;
      download.click();
      setTimeout(()=>URL.revokeObjectURL(url),5000);
      return true;
    },
    async openExternalUrl(url) {
      const link=document.createElement('a');
      link.href=String(url || '');
      link.click();
      return true;
    },
    async probeUrl(url) {
      try {
        const res=await fetch(String(url || ''),{method:'HEAD',signal:AbortSignal.timeout(4000)});
        return res.ok;
      } catch {
        return false;
      }
    },
    async export(nodes) {
      const names=new Set(['MCII 订阅','DIRECT','REJECT','PASS','COMPATIBLE']);
      const proxies=nodes.map(({config})=>{
        let name=config.name;
        for (let suffix=2;names.has(name);suffix++) name=config.name+' ('+suffix+')';
        names.add(name);
        return {...config,name};
      });
      const payload={proxies,'proxy-groups':[{name:'MCII 订阅',type:'select',proxies:proxies.map(node=>node.name)}],rules:['MATCH,MCII 订阅']};
      return window.mcii.downloadYaml(JSON.stringify(payload,null,2),'MCII-订阅.yaml');
    }
  };
}
