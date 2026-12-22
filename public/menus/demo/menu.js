const T = {
  en: { languageLabel:"Language", demo:"Demo menu: made-up café and prices. Translations not yet checked by native speakers.",
        title:"Sample Café", sub:"Menu · Prices in kip (LAK)", foot:"Scan, read, order at the counter.",
        sections:["Drinks","Food","Dessert"] },
  lo: { languageLabel:"ພາສາ", demo:"ເມນູຕົວຢ່າງ: ຮ້ານ ແລະ ລາຄາ ສົມມຸດ. ການແປຍັງບໍ່ໄດ້ກວດ.",
        title:"ຮ້ານກາເຟຕົວຢ່າງ", sub:"ເມນູ · ລາຄາເປັນກີບ", foot:"ສະແກນ, ອ່ານ, ສັ່ງທີ່ເຄົາເຕີ.",
        sections:["ເຄື່ອງດື່ມ","ອາຫານ","ຂອງຫວານ"] },
  zh: { languageLabel:"语言", demo:"示例菜单：店名和价格均为虚构，翻译尚未经母语者核对。",
        title:"示例咖啡馆", sub:"菜单 · 价格单位：基普 (LAK)", foot:"扫码看菜单，到柜台点餐。",
        sections:["饮品","餐点","甜点"] },
  th: { languageLabel:"ภาษา", demo:"เมนูตัวอย่าง: ร้านและราคาสมมติ คำแปลยังไม่ได้ตรวจโดยเจ้าของภาษา",
        title:"ร้านกาแฟตัวอย่าง", sub:"เมนู · ราคาเป็นกีบ (LAK)", foot:"สแกน อ่าน แล้วสั่งที่เคาน์เตอร์",
        sections:["เครื่องดื่ม","อาหาร","ของหวาน"] }
};
const ITEMS = [
  { s:0, p:20000, n:{en:"Lao coffee",lo:"ກາເຟລາວ",zh:"老挝咖啡",th:"กาแฟลาว"},
    d:{en:"Hot, strong, with condensed milk",lo:"ຮ້ອນ, ເຂັ້ມ, ໃສ່ນົມຂົ້ນ",zh:"热饮，浓郁，加炼乳",th:"ร้อน เข้มข้น ใส่นมข้น"} },
  { s:0, p:25000, n:{en:"Iced milk coffee",lo:"ກາເຟນົມເຢັນ",zh:"冰奶咖啡",th:"กาแฟนมเย็น"},
    d:{en:"Lao coffee over ice",lo:"ກາເຟລາວ ໃສ່ນ້ຳກ້ອນ",zh:"老挝咖啡加冰",th:"กาแฟลาวใส่น้ำแข็ง"} },
  { s:0, p:30000, n:{en:"Coconut shake",lo:"ໝາກພ້າວປັ່ນ",zh:"椰子冰沙",th:"มะพร้าวปั่น"},
    d:{en:"Fresh coconut, blended with ice",lo:"ໝາກພ້າວສົດ ປັ່ນກັບນ້ຳກ້ອນ",zh:"新鲜椰子加冰打制",th:"มะพร้าวสดปั่นกับน้ำแข็ง"} },
  { s:0, p:30000, n:{en:"Fruit smoothie",lo:"ໝາກໄມ້ປັ່ນ",zh:"鲜果冰沙",th:"ผลไม้ปั่น"},
    d:{en:"Mango, banana or passion fruit",lo:"ໝາກມ່ວງ, ໝາກກ້ວຍ ຫຼື ໝາກເສົາວະລົດ",zh:"芒果、香蕉或百香果",th:"มะม่วง กล้วย หรือเสาวรส"} },
  { s:1, p:35000, n:{en:"Rice noodle soup (khao piak sen)",lo:"ເຂົ້າປຽກເສັ້ນ",zh:"老挝米线汤",th:"ข้าวเปียกเส้น"},
    d:{en:"Chicken broth, fresh noodles, herbs",lo:"ນ້ຳຊຸບໄກ່, ເສັ້ນສົດ, ຜັກຫອມ",zh:"鸡汤、鲜米线、香草",th:"น้ำซุปไก่ เส้นสด ผักหอม"} },
  { s:1, p:45000, n:{en:"Chicken laap with sticky rice",lo:"ລາບໄກ່ ກັບ ເຂົ້າໜຽວ",zh:"老挝鸡肉拌，配糯米饭",th:"ลาบไก่ กับข้าวเหนียว"},
    d:{en:"Minced chicken, lime, herbs. Ask for mild or spicy",lo:"ໄກ່ສັບ, ໝາກນາວ, ຜັກ. ສັ່ງເຜັດ ຫຼື ບໍ່ເຜັດ",zh:"鸡肉末、青柠、香草，可选微辣或辣",th:"ไก่สับ มะนาว ผักหอม เลือกเผ็ดน้อยหรือเผ็ด"} },
  { s:1, p:40000, n:{en:"Egg fried rice",lo:"ເຂົ້າຂົ້ວໃສ່ໄຂ່",zh:"鸡蛋炒饭",th:"ข้าวผัดไข่"},
    d:{en:"With vegetables and lime",lo:"ໃສ່ຜັກ ແລະ ໝາກນາວ",zh:"配蔬菜和青柠",th:"ใส่ผักและมะนาว"} },
  { s:1, p:30000, n:{en:"Baguette sandwich",lo:"ເຂົ້າຈີ່ປາເຕ້",zh:"法棍三明治",th:"แซนด์วิชบาแก็ต"},
    d:{en:"Pâté, ham, pickled vegetables",lo:"ປາເຕ້, ແຮມ, ຜັກດອງ",zh:"肝酱、火腿、腌菜",th:"ปาเต้ แฮม ผักดอง"} },
  { s:2, p:35000, n:{en:"Mango sticky rice",lo:"ເຂົ້າໜຽວໝາກມ່ວງ",zh:"芒果糯米饭",th:"ข้าวเหนียวมะม่วง"},
    d:{en:"Ripe mango, coconut cream",lo:"ໝາກມ່ວງສຸກ, ກະທິ",zh:"熟芒果、椰浆",th:"มะม่วงสุก กะทิ"} }
];
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const fmt = n => n.toLocaleString("en-US") + " ₭";
function render(lang){
  if (!hasOwn(T, lang)) lang = "en";
  const t = T[lang];
  document.documentElement.lang = lang;
  document.title = t.title + " · GLORIFIER";
  document.querySelector(".langs").setAttribute("aria-label", t.languageLabel);
  document.getElementById("demo").textContent = t.demo;
  document.getElementById("title").textContent = t.title;
  document.getElementById("sub").textContent = t.sub;
  document.getElementById("foot").textContent = t.foot;
  const m = document.getElementById("menu"); m.innerHTML = "";
  t.sections.forEach((sec, i) => {
    const h = document.createElement("h2"); h.textContent = sec; m.appendChild(h);
    ITEMS.filter(x => x.s === i).forEach(x => {
      const row = document.createElement("div"); row.className = "item";
      const left = document.createElement("div");
      const n = document.createElement("div"); n.className = "name"; n.textContent = x.n[lang] || x.n.en;
      n.lang = x.n[lang] ? lang : "en";
      const d = document.createElement("div"); d.className = "desc"; d.textContent = x.d[lang] || x.d.en;
      d.lang = x.d[lang] ? lang : "en";
      left.append(n, d);
      const p = document.createElement("div"); p.className = "price"; p.textContent = fmt(x.p);
      row.append(left, p); m.appendChild(row);
    });
  });
  document.querySelectorAll(".langs button").forEach(b => b.setAttribute("aria-pressed", b.dataset.lang === lang));
}
document.querySelectorAll(".langs button").forEach(b => b.addEventListener("click", () => render(b.dataset.lang)));
let start = "en";
try { start = (navigator.language || "en").slice(0,2); } catch(e) {}
render(start);
