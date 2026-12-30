// Synthetic app session only. No production credentials or network requests.
import assert from 'node:assert/strict'
import test from 'node:test'
import {build} from 'esbuild'
import {chromium} from 'playwright'

test('iPhone Connections opens the correct Health profile and never mistakes a posted message for an upload',async()=>{
  const {outputFiles}=await build({
    stdin:{contents:`
      import {createRoot} from 'react-dom/client'
      import {PepperClient} from './app/pepper/pepper-client'
      createRoot(document.querySelector('#app')).render(<PepperClient />)
    `,loader:'tsx',resolveDir:process.cwd()},
    define:{'process.env.NEXT_PUBLIC_PEPPER_API_URL':'"https://pepper.invalid/api"','process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY':'"fixture"'},
    bundle:true,write:false,outdir:'app',jsx:'automatic',loader:{'.module.css':'local-css'},external:['/pepper-eucalyptus.png'],
  })
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH})
  try {
    const page=await browser.newPage({viewport:{width:320,height:685},userAgent:'Pepper-iOS',isMobile:true,hasTouch:true})
    page.setDefaultTimeout(5000)
    const member={id:'5b5aff10-f314-45d8-86d6-aa419707d4db',role:'adult_admin',slug:'demo',display_name:'Demo adult'}
    const gmail={email:'private@example.invalid',status:'reconnect_required',school_auto_check:true,school_checks_available:true}
    const integrations={gmail:{configured:true,status:gmail.status},sources:{gmail},apple_health:{status:'pending',connected:false}}
    const state={member,members:[member],events:[],groceries:[],familyTasks:[],privateTasks:[],captures:[],consequences:[],meals:[],integrations,progressive:true}
    const plan={items:[],counts:{},email:{},conflicts:[],generated_at:new Date().toISOString()}
    let syncs=0
    const problems=[]
    page.on('pageerror',error=>problems.push(error.message))
    await page.route('**/*',async route=>{
      const req=route.request()
      if(req.url()==='https://pepper.invalid/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1"><div id="app"></div>'})
      if(req.url()!=='https://pepper.invalid/api')return route.abort()
      const payload=req.postDataJSON()
      const result={state:{state},day_plan:{plan},pickup_feed:{ok:true,rides:[],notices:[],drivers:[],students:[]},section_state:{state:{integrations}},integration_status:{ok:true,...integrations}}[payload.action]
      if(payload.action==='source_sync'){
        assert.equal(payload.capability,'gmail')
        syncs++
        gmail.status='connected'
        gmail.last_attempt_at=gmail.last_success_at=new Date().toISOString()
        return route.fulfill({json:{ok:true,coverage:'Read-only Gmail'}})
      }
      if(!result)problems.push(payload.action)
      return route.fulfill({json:result||{}})
    })
    const launch=async()=>{
      await page.goto('https://pepper.invalid/')
      await page.evaluate(()=>{
        localStorage.setItem('pepper_family_session','test-session')
        window.calls=[]
        window.webkit={messageHandlers:{pepperCompanion:{postMessage:body=>window.calls.push(body)}}}
      })
      await page.addStyleTag({content:outputFiles.find(f=>f.path.endsWith('.css')).text})
      await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text})
      await page.getByRole('button',{name:'Open connections'}).tap()
    }
    await launch()
    await page.getByText(/School checks paused/).waitFor()
    assert.equal(syncs,0)
    await page.getByRole('button',{name:/Open Apple Health Bridge/}).tap()
    const messages=await page.evaluate(()=>window.calls)
    assert.deepEqual(messages,[{action:'open_health_bridge',member_id:member.id,member_name:member.display_name}])
    await page.evaluate(()=>window.dispatchEvent(new Event('pepper:health-bridge-synced')))
    await page.getByText(/activity hasn’t been verified/).waitFor()
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true)
    gmail.status='pending'
    await launch()
    await page.locator('#source-gmail').getByText(/Last successful sync:/).filter({hasNotText:'Not yet verified'}).waitFor()
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
    await page.getByRole('button',{name:'Your email',exact:true}).tap()
    await page.waitForFunction(()=>document.activeElement.id==='source-gmail')
    await page.locator('#source-gmail').getByRole('button',{name:'Sync now'}).tap()
    await page.getByText(/Sync completed/).waitFor()
    assert.equal(syncs,2)
    assert.deepEqual(problems,[])
  }finally{await browser.close()}
})
