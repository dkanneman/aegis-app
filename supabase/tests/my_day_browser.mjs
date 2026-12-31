// Three fresh browser contexts. All requests intercepted. Database calls use
// the local API and synthetic identities supplied by school_pickup_local.test.
import {build} from 'esbuild'
import {chromium} from 'playwright'
import assert from 'node:assert/strict'

export async function myDayFlow({mom,kid,sibling,call}) {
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
    const members=[mom,kid,sibling].map(({id,slug},i)=>({id,slug,role:['adult_admin','teen','child'][i],display_name:['Parent','Alex','Sam'][i]}))
    const errors=[]
    const view=async (actor,width,withCalendar=false)=>{
      const page=await browser.newPage({viewport:{width,height:825},isMobile:true,hasTouch:true,timezoneId:'America/Los_Angeles'})
      page.setDefaultTimeout(5200)
      page.on('pageerror',e=>errors.push(e.message))
      const member=members.find(m=>m.id===actor.id)
      const state={member,members,events:[],groceries:[],familyTasks:[],privateTasks:[],captures:[],consequences:[],meals:[],integrations:{},progressive:true}
      if(withCalendar)state.integrations.sources={calendar_read:{email:'test@example.invalid',status:'connected'}}
      const plan={items:[],counts:{},email:{},conflicts:[],generated_at:new Date().toISOString()}
      await page.route('**/*',async route=>{
        const req=route.request()
        if(req.url()==='https://pepper.invalid/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0}</style><div id="app"></div>'})
        if(req.url()!=='https://pepper.invalid/api')return route.abort()
        const {action,...body}=req.postDataJSON()
        if(action==='state')return route.fulfill({json:{state}})
        if(action==='day_plan'&&!withCalendar)return route.fulfill({json:{plan}})
        if(action==='section_state')return route.fulfill({json:{state:{}}})
        try {
          const result=await call(actor,action,body)
          return route.fulfill({json:result})
        } catch(e){errors.push(action+': '+e.message); return route.fulfill({status:500,json:{error:'Failed'}})}
      })
      const launch=async()=>{
        await page.goto('https://pepper.invalid/')
        await page.evaluate(()=>localStorage.setItem('pepper_family_session','synthetic'))
        await page.addStyleTag({content:outputFiles.find(f=>f.path.endsWith('.css')).text})
        await page.addScriptTag({content:outputFiles.find(f=>f.path.endsWith('.js')).text})
      }
      await launch()
      return {page,launch}
    }
    const fits=async p=>assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true)
    const capture=async (page,key)=>{
      if(process.env.MY_DAY_SHOTS)await page.screenshot({path:process.env.MY_DAY_SHOTS+'/'+key+'.png',fullPage:true})
    }
    const parent=(await view(mom,390)).page
    const teen=await view(kid,375)
    const child=await view(sibling,320)
    try {
      await parent.getByRole('button',{name:'Assign chore',exact:true}).tap()
      const dialog=parent.getByRole('dialog')
      await dialog.getByPlaceholder('What needs doing?').fill('Clear dinner plates')
      await dialog.getByLabel('Assign to').selectOption(kid.id)
      await dialog.getByRole('button',{name:'Add chore'}).tap()
      await dialog.waitFor({state:'detached'})
      await teen.launch()
      const my=teen.page.getByRole('region',{name:'My Day'})
      const task=my.getByRole('checkbox',{name:/Clear dinner plates/})
      await task.tap()
      await my.getByText('Star earned!').waitFor()
      await teen.launch()
      await my.getByText('Star earned!').waitFor()
      assert.equal(await task.getAttribute('aria-checked'),'true')
      await task.tap()
      await my.getByText('1/2 chores').waitFor()
      await task.tap()
      await my.getByText('Star earned!').waitFor()
      await fits(teen.page)
      await capture(teen.page,'teen-today')
      await my.getByRole('button',{name:'Tomorrow',exact:true}).tap()
      await my.getByRole('heading',{name:'Track practice'}).waitFor()
      await my.getByText('8:15 AM',{exact:true}).waitFor()
      const pack=my.getByRole('button',{name:'water bottle'})
      await pack.tap()
      assert.equal(await pack.getAttribute('aria-pressed'),'true')
      await my.locator('summary').filter({hasText:'Front gate'}).tap()
      await my.locator('details[open]').getByText('You’ve seen this pickup plan.').waitFor()
      await capture(teen.page,'teen-tomorrow')
      await fits(teen.page)
      await child.page.getByRole('checkbox',{name:/Feed the fish/}).waitFor()
      assert.doesNotMatch(await child.page.locator('body').innerText(),/Track practice|Clear dinner plates|Private appointment|Parent only|Confirm \$5/)
      await fits(child.page)
      await capture(child.page,'child')
      await parent.getByRole('button',{name:'Chore rewards'}).tap()
      const rewards=parent.getByRole('region',{name:'Family chores and rewards'})
      await rewards.getByText('$5 ready for parent review').waitFor()
      assert.equal(await rewards.getByText('2 of 2 chores done today').count(),2)
      await fits(parent)
      await capture(parent,'parent')
      await rewards.getByRole('button',{name:'Review five stars'}).tap()
      await rewards.getByRole('button',{name:'Confirm $5 credit'}).tap()
      await rewards.getByText('$5 family credit',{exact:true}).waitFor()
      await teen.launch()
      await my.getByText('$5 family credit',{exact:true}).waitFor()
      await rewards.getByRole('button',{name:/Mark \$5 settled/}).tap()
      await rewards.getByRole('button',{name:'Yes, mark $5 settled'}).tap()
      await rewards.getByText('$5 family credit',{exact:true}).waitFor({state:'detached'})
      await teen.launch()
      await my.getByText('$5 settled so far').waitFor()
      await fits(teen.page)
      await parent.getByRole('button',{name:'Assign chore',exact:true}).tap()
      await dialog.getByPlaceholder('What needs doing?').fill('Kitchen reset')
      await dialog.getByLabel('Assign to').selectOption(kid.id)
      await dialog.getByText('Favorites & group assignments').tap()
      await dialog.getByRole('button',{name:'Save as favorite'}).tap()
      await dialog.getByRole('button',{name:'Remove favorite'}).waitFor()
      await dialog.getByLabel(/More chores/).fill('Clear counter')
      await dialog.getByLabel('Alternate chores with').selectOption(sibling.id)
      await dialog.getByText('Preview 2 assignments').tap()
      await fits(parent)
      await capture(parent,'rotation')
      await dialog.getByRole('button',{name:'Assign group · 2'}).tap()
      await dialog.waitFor({state:'detached'})
      await teen.launch()
      const row=my.getByRole('checkbox',{name:/Kitchen reset/}).locator('..')
      await row.getByRole('button',{name:'Ask to swap'}).tap()
      await row.getByText(/Waiting for a parent/).waitFor()
      await parent.evaluate(()=>window.dispatchEvent(new Event('pepper:pickup')))
      await rewards.getByLabel('New chore owner').selectOption(sibling.id)
      await capture(parent,'swap')
      await rewards.getByRole('button',{name:'Reassign'}).tap()
      await rewards.getByText('Chore reassigned.').waitFor()
      await child.launch()
      await child.page.getByRole('checkbox',{name:/Kitchen reset/}).waitFor()
      await teen.launch()
      await my.getByText(/approved a chore swap/).waitFor()
      assert.equal(await row.count(),0)
      await teen.page.getByRole('button',{name:'Open connections'}).tap()
      await teen.page.getByText('My colors & reminders').tap()
      await teen.page.getByRole('button',{name:'Sea green'}).tap()
      await teen.page.getByLabel('Family requests').check()
      await teen.page.getByRole('button',{name:'Save my settings'}).tap()
      await teen.page.getByText('Saved for your profile.').waitFor()
      await fits(teen.page)
      await teen.launch()
      await my.locator('[class*="feature"]').first().waitFor()
      await teen.page.locator('[aria-label="My Day"][data-color="sea"]').waitFor()
      await fits(teen.page)
      // Exercise the actual day_plan and calendar_visibility handlers at phone width.
      const phone=await view(mom,375,true)
      const p=phone.page
      const hide=p.getByRole('button',{name:/Hide .*Track practice from my plan/})
      await hide.tap()
      const modal=p.getByRole('dialog',{name:'Hide from my plan?'})
      await modal.getByRole('button',{name:'Keep it'}).tap()
      await hide.tap()
      await modal.getByText('Hide this and future events in this series').waitFor()
      await modal.getByText(/All day · Athletics/).waitFor()
      await fits(p)
      if(process.env.MY_DAY_SHOTS)await p.screenshot({path:process.env.MY_DAY_SHOTS+'/calendar-hide.png'})
      await modal.getByRole('button',{name:'Hide just this event'}).tap()
      await hide.waitFor({state:'detached'})
      await phone.launch()
      await p.getByRole('button',{name:'Open connections'}).tap()
      const manage=p.getByRole('button',{name:'Manage events'})
      await manage.tap()
      const events=p.getByRole('dialog',{name:'Manage events'})
      await events.getByRole('button',{name:'Restore'}).waitFor()
      const search=events.getByRole('searchbox')
      await search.fill('track')
      assert.equal(await events.getByText(/All day/).count(),3)
      const upcoming=events.getByRole('button',{name:'Hide',exact:true})
      assert.equal(await upcoming.count(),2)
      await fits(p)
      if(process.env.MY_DAY_SHOTS)await p.screenshot({path:process.env.MY_DAY_SHOTS+'/calendar-list.png'})
      await upcoming.first().tap()
      await modal.getByText('Hide this and future events in this series').tap()
      await modal.waitFor({state:'detached'})
      for(const count of [2,1]){
        await manage.tap()
        const restore=events.getByRole('button',{name:'Restore'})
        await restore.first().waitFor()
        assert.equal(await restore.count(),count)
        if(count===2)assert.equal(await upcoming.count(),0)
        await restore.first().tap()
        await events.waitFor({state:'detached'})
      }
      await phone.launch()
      await hide.waitFor()
      await fits(p)
      assert.deepEqual(errors,[])
    } catch(e) {
      for (const p of [parent,teen.page,child.page]) console.error((await p.locator('body').innerText()).slice(0,540))
      console.error(errors)
      throw e
    }
  } finally {await browser.close()}
}
