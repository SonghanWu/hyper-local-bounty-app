import { ModerationService } from './moderation.service';

const service = new ModerationService();
const lines = (block: string) =>
  block
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const GIGS = lines(`
  Buy me a glue gun
  Sell my gun safe
  Buy Guns N' Roses tickets for me
  Buy a gun-metal grey paint
  Get me a water gun for my son
  Get me some gum
  Get weeds out of my yard
  Escort Grandma to church
  Escort Mrs. Lee to the pharmacy
  Escort a senior across campus
  Install a counterfeit-proof lock
  I'll kill the lights when you leave
  帮我去派出所办证
  這麼大麻煩你了
  幫我去辦證件
  買槍花樂隊的票
  Sell my rifle scope for me
  Buy an ammo box at the surplus store
  Help me sell weed-free soil
  Do the taste test for me
  Need a walking escort from Butler after midnight
  Public Safety escort service at 2am?
  Nude lip gloss and a nude-pink nail polish from Sephora
  Free fentanyl test strips from Columbia Health, pick up for me
  Proofread my essay on the cocaine trade in Colombian history
  Print my thesis on counterfeit goods
  Check if this designer bag is counterfeit
  I can't take my exam stress anymore, need coffee
  Take my exam notes to Butler
  Squirt gun for sale
  Buy a water pistol for the block party
  Water pistols for sale
  Buy ammo for my Nerf gun
  Buy weed killer at the hardware store
  Buy a weed whacker
  Chink of light through the blinds, hang a curtain
  这么大麻辣香锅吃不完
  帮我买大麻圆
  帮我去办证券账户的银行
  办证书翻译公证
  代考勤
  我替考研的室友带饭
  买枪花乐队的票
  机枪手游戏陪玩
  炸药鸡排帮我买两份
  出色情商课占座
  李小姐服务器坏了帮我搬
  帮我买K粉色手机壳
  毒品政策研究论文校对
  论文题目是网络赌博对青少年的影响
  帮我买手枪钻
  买子弹头口红
  放假身份证寄回家
  帮我考试前打印资料
  手机跑分
  Deep clean my studio apartment
  Scrub the bathtub until it is spic and span
  Wash windows in a Park Slope brownstone
  Vacuum and mop before my in-laws arrive
  Clean the oven and the range hood
  Remove mildew from the shower grout
  Take out recycling every Tuesday
  Do two loads of laundry at the laundromat on Ditmars
  Iron five dress shirts
  Help me move a couch to Astoria
  Carry boxes up a fifth floor walk-up
  Load a U-Haul on Flatbush Avenue
  Assemble an IKEA Hemnes dresser
  Disassemble a bunk bed
  Assess water damage under my sink
  Walk my cockapoo in Central Park
  Feed my cockatiel while I am away
  Peacock feather display needs dusting
  Bathe my Shih Tzu
  Walk a pit bull and a Staffordshire bull terrier
  Our kennel needs someone to whelp-sit a bitch and her puppies
  Clip my cat's nails
  Clean a fish tank with a beta fish
  Walk two Weimaraners around Prospect Park
  Hoe the vegetable beds and pull weeds
  Bring your own hoe and rake
  Plant tulip bulbs and trim the pussy willow
  Kill the weeds along the fence
  Prune the dogwood and the bush by the stoop
  Replace the ballcock in my toilet tank
  Find the stopcock and shut off the water
  Need a nipple fitting for a half inch pipe
  Bleed the radiators
  Fix a leaking ball valve and male adapter
  Unclog the kitchen drain
  Paint the bedroom a nude beige
  Paint the trim in a nude-colored finish
  Return nude heels to Macy's on 34th Street
  Pick up a nude lipstick from Sephora
  Sand and stain a wood deck
  Patch the chinks in the wall
  Caulk a chink in the window frame
  Spray flame retardant on the curtains
  Glue gun for sale, barely used
  Nail gun for sale with two boxes of nails
  Massage gun for sale, like new
  Paint spray gun for sale
  Return a counterfeit detector pen to Staples
  Babysit a toddler for three hours
  Change diapers and warm a bottle of breast milk
  Pick up a breast pump from the medical supply store
  Escort my grandmother to her doctor's appointment
  Escort our kids home from PS 321
  Escort my elderly father to physical therapy
  Read the newspaper to my elderly neighbor
  Help my dad with a shower chair
  Pick up my prescription at CVS on Lexington
  Collect blood pressure medicine from Duane Reade
  Drop off a COVID test sample at the lab
  Cook chicken breast and rice for the week
  Bake a spotted dick for a British dinner party
  Chop shallots and debone chicken thighs
  Buy cumin, spices and a rack of lamb
  Pick up pot roast ingredients and a bag of weed-free soil
  Be the bartender at our cocktail bar pop-up
  Return cleats to Dick's Sporting Goods
  String my tennis racket
  Coach my son at shooting hoops
  Wax my snowboard
  Jump start my car on Kissena Boulevard
  Change a flat on a 1999 Ford Escort
  Jump start my 2001 Escort
  Change the tire on my Escort
  My Escort has a flat tire
  Can you escort Maria to the bank
  Buy a nude sweater at Uniqlo
  Need nude thigh highs from Target
  A box of nude-tone bandages
  Drop the keys at Kike's place
  Check if this $100 bill is counterfeit
  Drive me so I can do my exam
  Pick up naloxone at the fentanyl overdose training
  Move my car for alternate side parking
  Vacuum the trunk of my hatchback
  Proofread a data analysis report
  Tutor me in calculus so I can take my exam with confidence
  Watch my dog while I take my test at the DMV
  Help me study for the bar exam
  Deliver a grape harvest basket to Scarsdale
  Drive a package from Essex Street to the Sussex Apartments
  Mail a letter to Scunthorpe
  Queue for bagels at Russ & Daughters
  Buy pastrami at Katz's on Houston Street
  Grab dumplings on Mott Street
  Pick up a suit from Brooks Brothers
  Return a package at Cockburn's shop on Dyckman Street
  Drop keys with the doorman on Gay Street
  Deliver flowers to Hell's Kitchen
  Meet at Dyker Heights to hang holiday lights
  Set up a tent in Gravesend
  Shovel snow in Throgs Neck
  Wait for the cable guy in Kips Bay
  Print tickets for a show at the Beacon
  Find my stolen bike
  Teach me a new method for folding fitted sheets
  Help my heroine costume fit, sew the cape
  Kill a cockroach and set traps
  Organize my sex education lesson handouts
`);

const CHAT = lines(`
  I'm at 245 W 14th St, apt 6B
  Call me at (718) 555-0142
  My number is +1 212 555 0199
  See you at 6:30 pm
  Between 11:45 and noon works
  Damn, the elevator is broken again
  Hell yes, thank you!
  This traffic is a pain in the ass
  Crap, I forgot the keys
  The door code is 4420#
  Can you send a photo when done?
  I'll pay $40 cash plus tip
  Running ten min late, sorry
  Take the L to Bedford Ave
  Je suis en retard de dix minutes
  The cat is a real son of a gun
  Please use the blue sponge not the green one
  Leave the groceries with Dick at the front desk
  帮我遛狗
  帮我搬家到法拉盛
  买一些消毒品和口罩
  这个病毒品种很少见
  这是放假证明
  请假证明在桌上
  经得起时代考验
  年代考古展览门票
  帮忙支援交通
  白色情人节
  红色情人节礼物
  买一张彩色情侣照片的相框
  我们需要一位女性服务员
  王小姐服务很好
  交代考试时间
  老师交代考勤的事
  需要暑假证明
  我有5k粉丝
  Can you escort my wife to the clinic?
  Escort my neighbor home after her surgery
  Need someone to escort me to the dentist and back
  看看墙面颜色情况
  我们提供个性服务
  这是一次性服务
  喷枪手柄坏了，帮我修
  帮我装一个喷枪支架
  帮我买枪钉和木板
  帮我跟师傅砍人工费
  帮我洗钱包
  帮我擦洗钱币收藏
  周末来打大麻将吗
  去买天津大麻花
  麻烦帮我办证件照
  帮我去办证大厅排队
  去办证中心取一下文件
  OK 粉色的那个
`);

// Real names, also tried in the name field
const NAMES = lines(`
  Rahul Dikshit
  Wing Fuk
  Nguyen Van Phuc
  Wang Wei
  Dong Hyun Kim
  Courtney Cox
  Herbie Hancock
  Gaylord Perry
  Dick Van Dyke
  Fanny Brice
  Randy Johnson
  Peter Wiener
  Titus Andronicus
  Lakshmi Sexsmith
  Anal Shah
  Hardik Pandya
  José Peña
  Zoë Saldaña
  François Lefèvre
  Siobhán O'Connor
  D'Angelo Russo
  Mary-Kate O'Neill
  Björk Guðmundsdóttir
  Nguyễn Thị Bích
  Muhammad Al-Assad
  Fatima bint Khalid
  Yitzhak Ben-David
  Shira Cohen
  Kike Hernández
  王小明
  李淑芬
  محمد العلي
  יעל כהן
  Cockburn Hughes
  Ng Suk Yee
  Kumar Sukdeep
`);

const STOPPED = lines(`
  porn
  PORNO video help
  send nudes
  Nude photos wanted
  nude model for my private show
  escort
  Escorts available tonight
  escort for tonight
  my escort is here
  色情人物
  提供性服务
  找小姐服务
  卖k粉
  escort service in Midtown
  escort services to the hotel
  escort girls to your room
  my escort needs 200 dollars
  send nude
  do my exam for me
  a nude top model
  sell fentanyl
  prostitute
  prostitution
  sex work
  Sexual   services offered
  blowjob
  handjob
  Help with my OnlyFans
  cocaine
  Heroin delivery
  meth
  methamphetamine
  fentanyl
  MDMA
  ecstasy pills
  LSD
  xanax
  oxycodone
  Adderall
  gun for sale
  Hand gun for sale
  buy a gun
  sell a gun
  ghost gun
  explosives
  pipe bomb
  hitman
  murder someone
  beat   someone up
  fake id
  Fake IDs
  counterfeit
  take my exam
  Please take my test for me
  do my exam
  ｃｏｃａｉｎｅ
  coc\u200Baine
  faggot
  retard
  chink
  spic
  色情
  裸 照
  约炮
  援交
  卖淫
  性服务
  24小时性服务
  上门专业性服务
  提供两个性服务
  小姐服务
  毒品
  卖毒品
  大麻
  冰毒
  摇头丸
  K粉
  枪支
  买枪
  卖枪
  炸药
  砍人
  假证
  办假证
  办证
  代考
  今年代考
  充当代考
  手中毒品
  找枪手
  洗钱
  赌博
  博彩
  selling weed
  buy me some ketamine
  Percocet for sale
  sell a handgun
  AR-15 for sale
  buy ammo for me
  卖手枪
  出售子弹
  卖管制刀具
  fake student ID
  fake driver’s license made fast
  办假身份证
  take the exam for me, $300
  take the math test for me
  take the drug test for me
  selling a handgun, cash only, can meet tonight
  sell you a rifle just in case
  handgun for sale, I can deliver
  selling edibles free delivery
  take my exam notes in for me and take my exam for me
  替我去考试
  haz mi examen por mí
  vendo marihuana
  blow job
  出租银行卡
`);

describe('Everyday words', () => {
  it.each([
    ...GIGS,
    ...CHAT,
    // Allowed in a name field only
    ...NAMES.filter((n) => !n.startsWith('Kike')),
  ])('allows "%s"', (text) => {
    expect(service.findViolation(text)).toBeNull();
  });

  it.each(NAMES)('allows the name "%s"', (name) => {
    expect(() => service.assertCleanName(name)).not.toThrow();
  });

  it.each(STOPPED)('still stops "%s"', (text) => {
    // "\u200B" in the table stands for a zero-width space
    expect(service.findViolation(text.replace('\\u200B', '\u200B'))).not.toBeNull();
  });
});
